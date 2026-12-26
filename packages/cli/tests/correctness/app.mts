// Installs the modules into a fresh Express app, runs it on one or two servers, and breaks things.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EFFECT_MODEL, hasTransactions, jobsApp } from './jobs-app.mts'
import { startFakeStripe } from '../../../payments/src/templates/fake-stripe'
import { notificationsApp } from './notifications-app.mts'
import { MOST_BYTES } from './uploads.mts'

export type Database = 'sqlite' | 'postgres' | 'mysql' | 'mongodb'
export type Orm = 'drizzle' | 'prisma' | 'none'
export type Random = () => number
export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/index.js')
const FEATURES: Record<string, (database: Database, hasAuth: boolean) => string[]> = {
  auth: () => ['email-password', 'magic-link', 'totp', 'teams', 'headless'],
  // two servers only reach each other's people through Redis
  chat: (database, hasAuth) => ['headless', database === 'sqlite' ? 'single-server' : 'redis', hasAuth ? 'sedim-auth' : 'own-users'],
  jobs: () => ['always-on'],
  // with S3_BUCKET_URL, S3_KEY and S3_SECRET, files go into that bucket
  uploads: (_, hasAuth) => [process.env['S3_BUCKET_URL'] ? 's3' : 'disk', 'headless', hasAuth ? 'sedim-auth' : 'own-users'],
  payments: (_, hasAuth) => ['headless', hasAuth ? 'sedim-auth' : 'own-users'],
  notifications: (_, hasAuth) => ['email', 'push', 'headless', hasAuth ? 'sedim-auth' : 'own-users'],
}

const PROJECT = {
  'src/index.ts': `import express from 'express'

const app = express()
app.use(express.json())
app.listen(process.env.PORT)
`,
  'tsconfig.json': JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', types: ['node'], strict: true, skipLibCheck: true, noEmit: true },
    include: ['src'],
  }),
  // SQLite answers so fast that a crash would hardly ever hit the moment between two writes
  'slow.mjs': `import { Sqlite3Client } from '@libsql/client/sqlite3'
for (const name of ['execute', 'batch']) {
  const real = Sqlite3Client.prototype[name]
  Sqlite3Client.prototype[name] = async function (...input) {
    await new Promise(resolve => setTimeout(resolve, Math.random() * 6))
    return real.apply(this, input)
  }
}
`,
}

export function install(dir: string, database: Database, orm: Orm, modules: string[]): void {
  const isPrisma = orm === 'prisma'
  const files: Record<string, string> = {
    ...PROJECT,
    ...(isPrisma && {
      'prisma/schema.prisma': `generator client {\n  provider = "prisma-client-js"\n}\n\ndatasource db {\n  provider = "${database === 'postgres' ? 'postgresql' : database}"\n  url = env("DATABASE_URL")\n}\n`,
    }),
    'package.json': JSON.stringify({
      name: 'correctness',
      private: true,
      type: 'module',
      scripts: { start: 'tsx src/index.ts' },
      dependencies: {
        express: '^5.2.1',
        ...(isPrisma ? { '@prisma/client': '^6.19.0' } : { ...(orm === 'drizzle' && { 'drizzle-orm': '^0.45.2' }), ...{ sqlite: { '@libsql/client': '^0.15.0' }, postgres: { pg: '^8.16.0' }, mysql: { mysql2: '^3.15.0' }, mongodb: { mongodb: '^7.0.0' } }[database] }),
      },
      devDependencies: { typescript: '^5.9.0', tsx: '^4.20.0', ...(isPrisma && { prisma: '^6.19.0' }), ...(orm === 'drizzle' && { 'drizzle-kit': '^0.31.0' }), '@types/express': '^5.0.6', '@types/node': '^22.0.0', '@types/pg': '^8.15.0' },
    }),
    ...(database === 'sqlite' && !isPrisma && { 'src/db/index.ts': "import { drizzle } from 'drizzle-orm/libsql'\n\nexport const db = drizzle(process.env.DATABASE_URL!)\n" }),
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    writeFileSync(path.join(dir, name), content)
  }
  const run = (command: string, ...input: string[]) => execFileSync(command, input, { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] })
  run('git', 'init', '-q')
  run('npm', 'install', '--no-audit', '--no-fund', '--prefer-offline', '--silent')
  // one after the other, as people add them
  for (const name of modules) run(process.execPath, CLI, 'add', name, '--with', FEATURES[name]!(database, modules.includes('auth')).join(','), '-y')
  const put = (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
      writeFileSync(path.join(dir, name), content)
    }
  }
  const mount = (from: string, name: string, at: string) => {
    const entry = path.join(dir, 'src/index.ts')
    writeFileSync(entry, `import { ${name} } from '${from}'\n${readFileSync(entry, 'utf8').replace('app.use(express.json())', `app.use(express.json())\napp.use('${at}', ${name})`)}`)
  }
  if (modules.includes('notifications')) {
    put(notificationsApp(modules.includes('auth')))
    mount('./notifications-routes', 'notificationsTestRoutes', '/notify')
  }
  if (modules.includes('uploads')) {
    put({
      'src/sedim/uploads/kinds.ts': `import type { Kinds } from './service'

export const uploadKinds = { file: {}, open: { canRead: () => true } } satisfies Kinds
export const limitsOf = async () => ({ files: 1e6, bytes: ${MOST_BYTES} })
`,
      ...(!modules.includes('auth') && { 'src/sedim/upload-users.ts': "export const uploadUsers = { getUserId: async (request: Request) => request.headers.get('x-user') }\n" }),
    })
  }
  if (modules.includes('payments')) {
    put({
      'src/sedim/payments/plans.ts': `import type { Plans } from './access'

export const plans = { pro: { label: 'Pro', prices: { month: 'price_pro_month' } }, team: { label: 'Team', prices: { month: 'price_team_month' } } } satisfies Plans
export const graceDays = 7
`,
      ...(!modules.includes('auth') && { 'src/sedim/payment-users.ts': "export const paymentUsers = {\n  getUser: async (request: Request) => {\n    const id = request.headers.get('x-user')\n    return id ? { id } : null\n  },\n}\n" }),
    })
  }
  if (modules.includes('jobs')) {
    put(jobsApp(database, orm))
    if (isPrisma) appendFileSync(path.join(dir, 'prisma/schema.prisma'), EFFECT_MODEL)
    mount('./jobs-routes', 'jobsRoutes', '/test')
  }
  if (isPrisma) run('npx', 'prisma', 'generate')
  run('npx', 'tsc', '--noEmit')

  // the limits have tests of their own. Here they would only stop the work
  const change = (file: string, from: RegExp, to: string) => {
    const target = path.join(dir, 'src/sedim', file)
    if (!existsSync(target)) return
    const text = readFileSync(target, 'utf8')
    if (!from.test(text)) throw new Error(`${file} changed, so the correctness tests have to change too: ${from}`)
    writeFileSync(target, text.replace(from, to))
  }
  change('auth/core/rate-limit.ts', /maxAttempts: \d+/g, 'maxAttempts: 1e9')
  change('chat/rules.ts', /ChatRules = \{/, 'ChatRules = {\n  limits: { sendsPerMinute: 1e9, invitesPerHour: 1e9, uploadsPerHour: 1e9 },')
  change('payments/handler.ts', /const PER_MINUTE = \d+/, 'const PER_MINUTE = 1e9')
  change('payments/access.ts', /const MINUTE = 60_000/, 'const MINUTE = 500')
  change('jobs/engine.ts', /const waitAfter = .*/, 'const waitAfter = (_: number) => 200')
  // a stopped server and a push service that is away use up tries, and waiting 200 ms does not outlast them as the real wait does
  if (modules.includes('jobs') && (modules.includes('auth') || modules.includes('notifications'))) change('jobs/links.ts', /attempts: \d+/g, 'attempts: 1e6')
  // here the emails do go through the jobs
  if (modules.includes('jobs')) change('auth/core/email-transport.ts', / && !process\.env\['SEDIM_TEST_OUTBOX'\]/, '')
  if (modules.includes('notifications')) {
    change('notifications/config.ts', /process\.env\['SEDIM_TEST_OUTBOX'\] \? undefined : /, '')
    // there is no push service here, so it is written down, and sometimes it is away
    change('notifications/push.ts', /await webpush\.sendNotification\(.*/, "if (Math.random() < 0.1) throw Object.assign(new Error('away'), { statusCode: 503 })\n      const { appendFileSync } = await import('node:fs')\n      appendFileSync(process.env.PUSH_LOG!, JSON.stringify({ endpoint, p256dh, auth, options, notice }) + '\\n')")
  }
  if (process.env['S3_BUCKET_URL']) change('uploads/config.ts', /process\.env\['SEDIM_TEST_OUTBOX'\] \? new DiskFiles\(folder\) : /, '')
  if (modules.includes('chat') && !modules.includes('auth')) {
    writeFileSync(
      path.join(dir, 'src/sedim/chat-users.ts'),
      `const person = (id: string) => ({ id, name: id, email: id + '@example.com' })
export const chatUsers = {
  getUserId: async (request: Request) => request.headers.get('x-user'),
  findUserById: async (id: string) => person(id),
  findUserByEmail: async (email: string) => person(email.split('@')[0]!),
}
`,
    )
  }
}

const freePort = () =>
  new Promise<number>(resolve => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

/** The program in PATH, in the folder named by an environment variable, or in the Nix store. */
function find(program: string, variable: string): string {
  const store = '/nix/store'
  const nix = existsSync(store) ? readdirSync(store).filter(name => /-(postgresql|redis)-\d/.test(name)).map(name => `${store}/${name}/bin`) : []
  const debian = existsSync('/usr/lib/postgresql') ? readdirSync('/usr/lib/postgresql').map(version => `/usr/lib/postgresql/${version}/bin`) : []
  const found = [process.env[variable] ?? '', ...process.env['PATH']!.split(':'), ...debian, ...nix].find(folder => existsSync(path.join(folder, program)))
  if (!found) throw new Error(`${program} is not installed. Set ${variable} to its folder.`)
  return path.join(found, program)
}

/** Sits between the app and the database: makes it slow, so crashes land between two writes, and cuts connections. */
async function slowProxy(host: string, target: number, random: Random) {
  const open = new Set<Socket>()
  const port = await freePort()
  const server = createServer(client => {
    const upstream = connect(target, host)
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      open.add(from)
      from.on('data', data => {
        if (from === upstream) return void to.write(data)
        from.pause()
        setTimeout(() => {
          to.write(data)
          from.resume()
        }, random() * 6)
      })
      from.on('error', () => {})
      from.on('close', () => {
        open.delete(from)
        to.destroy()
      })
    }
  }).listen(port, '127.0.0.1')
  return {
    port,
    cut: () => {
      for (const socket of open) if (random() < 0.5) socket.destroy()
    },
    close: () => server.close(),
  }
}

export type Running = Awaited<ReturnType<typeof start>>

export async function start(dir: string, database: Database, orm: Orm, random: Random) {
  const data = mkdtempSync(path.join(dir, 'run-'))
  const outbox = path.join(data, 'mail')
  mkdirSync(outbox)
  const helpers: ChildProcess[] = []
  const stopHelpers = () => helpers.forEach(helper => helper.kill('SIGKILL'))
  process.on('exit', stopHelpers)
  const { DATABASE_SERVER, REDIS_SERVER } = process.env
  let url = `file:${path.join(data, 'app.db')}`
  let direct = url
  let redis = REDIS_SERVER ?? ''
  let proxy: Awaited<ReturnType<typeof slowProxy>> | undefined
  if (database !== 'sqlite' && DATABASE_SERVER) {
    // a new database on a server that runs already, such as in Docker
    const server = new URL(`/run${Date.now()}`, DATABASE_SERVER)
    direct = server.href
    proxy = await slowProxy(server.hostname, Number(server.port), random)
    server.host = `127.0.0.1:${proxy.port}`
    url = server.href
  } else if (database === 'mysql' || database === 'mongodb') throw new Error('Set DATABASE_SERVER and REDIS_SERVER, see README.md')
  else if (database === 'postgres') {
    const cluster = path.join(data, 'pg')
    execFileSync(find('initdb', 'PG_BIN'), ['-D', cluster, '-U', 'postgres', '-A', 'trust'], { stdio: 'ignore' })
    const [port, redisPort] = [await freePort(), await freePort()]
    helpers.push(spawn(find('postgres', 'PG_BIN'), ['-D', cluster, '-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories=', '-c', 'fsync=off'], { stdio: 'ignore' }))
    helpers.push(spawn(find('redis-server', 'REDIS_BIN'), ['--port', String(redisPort), '--save', '', '--bind', '127.0.0.1'], { cwd: data, stdio: 'ignore' }))
    proxy = await slowProxy('127.0.0.1', port, random)
    direct = `postgres://postgres@127.0.0.1:${port}/postgres`
    url = `postgres://postgres@127.0.0.1:${proxy.port}/postgres`
    redis = `redis://127.0.0.1:${redisPort}`
    await sleep(1500)
  }
  const stripe = await startFakeStripe()
  const base = { ...process.env, STRIPE_SECRET_KEY: 'sk_test_only', STRIPE_WEBHOOK_SECRET: stripe.webhookSecret, STRIPE_TEST_SERVER: stripe.url, AUTH_SECRET: 'only-for-tests-only-for-tests-only-for-tests', SEDIM_TEST_OUTBOX: outbox, CHAT_FILES_DIR: path.join(data, 'files'), UPLOADS_DIR: path.join(data, 'uploads'), JOBS_LOG: path.join(data, 'jobs.log'), PUSH_LOG: path.join(data, 'push.log'), NOTIFICATIONS_SECRET: 'only-for-tests', REDIS_URL: redis }
  if (database === 'mysql' && orm === 'drizzle') {
    // drizzle-kit does not create the database, Prisma does
    const create = "const [url, name] = process.argv.slice(1); const c = await (await import('mysql2/promise')).createConnection(url); await c.query('create database ' + name); await c.end()"
    execFileSync(process.execPath, ['--input-type=module', '-e', create, new URL('/', direct).href, new URL(direct).pathname.slice(1)], { cwd: dir })
  }
  if (orm !== 'none') execFileSync('npx', orm === 'prisma' ? ['prisma', 'db', 'push', '--skip-generate'] : ['drizzle-kit', 'push', '--force'], { cwd: dir, env: { ...base, DATABASE_URL: direct }, stdio: ['ignore', 'ignore', 'inherit'] })

  let log = ''
  let stopping = false
  const crashes: string[] = []
  const servers = await Promise.all(
    (database === 'sqlite' ? [0] : [0, 1]).map(async () => ({ port: await freePort(), child: undefined as ChildProcess | undefined, up: false })),
  )
  type Server = (typeof servers)[number]
  async function boot(server: Server): Promise<void> {
    const input = ['--import', 'tsx', ...(database === 'sqlite' && orm === 'drizzle' ? ['--import', './slow.mjs'] : []), 'src/index.ts']
    const child = spawn(process.execPath, input, {
      cwd: dir,
      env: { ...base, DATABASE_URL: url, PORT: String(server.port), APP_URL: `http://127.0.0.1:${server.port}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    server.child = child
    let tail = ''
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', text => {
      log += text
      tail = (tail + text).slice(-1500)
    })
    child.on('exit', code => {
      server.up = false
      // null after our own SIGKILL. A number means the app ended by itself
      if (code !== null && !stopping) crashes.push(tail)
    })
    for (let i = 0; i < 300 && child.exitCode === null; i++) {
      if (await fetch(`http://127.0.0.1:${server.port}/`).then(() => true, () => false)) return void (server.up = true)
      await sleep(50)
    }
    throw new Error(`The app did not start:\n${tail}`)
  }
  async function kill(server: Server): Promise<void> {
    const { child } = server
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const ended = new Promise(resolve => child.once('exit', resolve))
    server.up = false
    child.kill('SIGKILL')
    await ended
  }
  await Promise.all(servers.map(boot))

  return {
    stripe,
    dir,
    data,
    hasTransactions: hasTransactions(database, orm),
    /** Unexpected ends of the app, with the last lines it printed. */
    crashes,
    log: () => log,
    cut: proxy?.cut,
    /** The address of a server that is up, a random one if there are several. */
    async address(): Promise<string> {
      for (;;) {
        const up = servers.filter(s => s.up)
        if (up.length > 0) return `http://127.0.0.1:${up[Math.floor(random() * up.length)]!.port}`
        await sleep(20)
      }
    },
    /** As a power cut: nothing gets to finish. */
    async crashOne(): Promise<void> {
      const server = servers[Math.floor(random() * servers.length)]!
      await kill(server)
      await boot(server)
    },
    async restartAll(): Promise<void> {
      await Promise.all(servers.map(kill))
      await sleep(300) // the database notices, and drops what was not finished
      await Promise.all(servers.map(boot))
    },
    mails: (to: string): string[] =>
      readdirSync(outbox).filter(file => file.endsWith('.json')).sort().map(file => JSON.parse(readFileSync(path.join(outbox, file), 'utf8'))).filter(mail => mail.to === to).map(mail => mail.text),
    async stop(): Promise<void> {
      stopping = true
      await Promise.all(servers.map(kill))
      stripe.stop()
      proxy?.close()
      stopHelpers()
    },
  }
}
