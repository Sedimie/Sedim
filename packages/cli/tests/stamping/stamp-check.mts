// Stamps auth from this checkout into fresh projects, installs its packages and type checks them.
// Usage: pnpm test:stamp-check [nextjs|express|hono|fastify|prisma ...]   (needs network for npm install)
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile as write } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createAuthPlanConfig } from '../../../auth/src/plan-config'
import { createChatPlanConfig } from '../../../chat/src/plan-config'
import { createJobsPlanConfig } from '../../../jobs/src/plan-config'
import { createNotificationsPlanConfig } from '../../../notifications/src/plan-config'
import { createPaymentsPlanConfig } from '../../../payments/src/plan-config'
import { createUploadsPlanConfig } from '../../../uploads/src/plan-config'
import { detect } from '../../src/detector/index'
import { buildPlan } from '../../src/thinker/index'
import { addToPrisma } from '../../src/writer/own-tables'
import { writeFile } from '../../src/writer/write-file'

const run = promisify(execFile)
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const features = ['email-password', 'magic-link', 'oauth-google', 'oauth-github', 'oauth-discord', 'totp', 'passkeys', 'teams', 'headless', 'rbac', 'session-cookie']

// Each of these must compile without the code and files of the other features.
const combinations = [
  ['email-password'],
  ['magic-link'],
  ['oauth-google'],
  ['email-password', 'totp', 'themed', 'modern'],
  ['magic-link', 'oauth-github', 'jwt', 'tailwind'],
  ['oauth-discord', 'totp', 'rbac'],
  ['email-password', 'abac', 'jwt'],
  ['email-password', 'teams'],
  ['magic-link', 'passkeys', 'themed', 'minimal'],
]

// NixOS has no prebuilt Prisma engines, so the prisma check only runs elsewhere, such as in CI.
const prismaProject: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'stamp-check',
    private: true,
    type: 'module',
    dependencies: { express: '^5.2.1', '@prisma/client': '^6.19.0' },
    devDependencies: {
      prisma: '^6.19.0',
      tsx: '^4.20.0',
      typescript: '^5.9.0',
      '@types/node': '^22.0.0',
      '@types/express': '^5.0.6',
    },
  }),
  'prisma/schema.prisma':
    'generator client {\n  provider = "prisma-client-js"\n}\n\ndatasource db {\n  provider = "sqlite"\n  url = env("DATABASE_URL")\n}\n\n',
}

const drizzleProject = (stack: string): Record<string, string> => ({
    'package.json': JSON.stringify({
      name: 'stamp-check',
      private: true,
      type: 'module',
      dependencies: { [stack]: { express: '^5.2.1', hono: '^4.12.0', fastify: '^5.12.0' }[stack], 'drizzle-orm': '^0.45.2', '@libsql/client': '^0.15.0' },
      devDependencies: { typescript: '^5.9.0', '@types/node': '^22.0.0', ...(stack === 'express' && { '@types/express': '^5.0.6' }) },
    }),
    'src/db/index.ts': "import { drizzle } from 'drizzle-orm/libsql'\n\nexport const db = drizzle('file:app.db')\n",
})

async function makeProject(stack: string, dir: string): Promise<void> {
  if (stack === 'nextjs') {
    await cp(path.join(repo, 'apps/playground/nextjs-drizzle-ts'), dir, {
      recursive: true,
      filter: from => !/node_modules|\.next|package-lock/.test(path.relative(repo, from)),
    })
    return
  }
  const files: Record<string, string> = {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', types: ['node'], strict: true, skipLibCheck: true, noEmit: true, esModuleInterop: true },
      include: ['src'],
    }),
    ...(stack === 'prisma' ? prismaProject : drizzleProject(stack)),
  }
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await write(path.join(dir, name), content)
  }
}

const prismaEnv = { ...process.env, DATABASE_URL: 'file:./app.db' }

async function setUpPrisma(dir: string): Promise<void> {
  // a project that already has users keeps them
  await appendFile(path.join(dir, 'prisma/schema.prisma'), 'model User {\n  id    String @id\n  email String @unique\n  bio   String?\n}\n')
  await addToPrisma(dir, await readFile(path.join(dir, 'src/sedim/auth/schema.prisma'), 'utf8'))
  await cp(path.join(path.dirname(fileURLToPath(import.meta.url)), 'flow.ts'), path.join(dir, 'src/flow.ts'))
  await run('npx', ['prisma', 'db', 'push'], { cwd: dir, env: prismaEnv })
}

async function checkCombinations(dir: string, ctx: Awaited<ReturnType<typeof detect>>): Promise<void> {
  for (const selected of combinations) {
    const withUi = selected.includes('themed') || selected.includes('tailwind') ? selected : [...selected, 'headless']
    const config = createAuthPlanConfig({ ...ctx, supports: ['feature-blocks'] }, withUi as never)
    const plan = await buildPlan(ctx, config, withUi)
    for (const folder of ['src/sedim', 'src/app/login', 'src/app/signup', 'src/app/two-factor', 'src/app/passkeys', 'src/app/teams', 'src/app/join', 'src/app/forgot-password', 'src/app/reset-password'])
      await rm(path.join(dir, folder), { recursive: true, force: true })
    for (const file of plan.filesToCreate) await writeFile(dir, file)
    await run('npx', ['tsc', '--noEmit'], { cwd: dir }).catch(err => {
      throw new Error(`only ${selected.join(', ')}\n${err.stdout}`)
    })
    if (selected.length === 1 && selected[0] === 'email-password') {
      const extra = plan.filesToCreate.map(x => x.path).filter(p => /core\/(jwt|rbac|abac|oidc|totp|pkce)/.test(p))
      if (extra.length > 0 || plan.dependenciesToInstall.includes('jose')) throw new Error(`email-password also installs ${extra}`)
    }
  }
}

// Chat goes on top of an installed auth, with each delivery and screen.
async function checkChat(dir: string): Promise<void> {
  const ctx = { ...(await detect(dir)), supports: ['feature-blocks' as const] }
  for (const selected of [['redis', 'headless', 'own-users'], ['redis', 'styled', 'push', 'sedim-auth'], ['single-server', 'headless', 'sedim-auth']]) {
    await rm(path.join(dir, 'src/sedim/chat'), { recursive: true, force: true })
    const config = createChatPlanConfig(ctx, selected)
    if (config._unsupportedReasons) throw new Error(config._unsupportedReasons.join('\n'))
    const plan = await buildPlan(ctx, config, selected)
    for (const file of plan.filesToCreate) await put(dir, file.path, file.content!)
    if (plan.dependenciesToInstall.length > 0) await run('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', '--prefer-offline', ...plan.dependenciesToInstall, ...plan.devDependenciesToInstall], { cwd: dir })
    await run('npx', ['tsc', '--noEmit'], { cwd: dir }).catch(err => {
      throw new Error(`chat with ${selected.join(', ')}\n${err.stdout}`)
    })
  }
}

// Jobs go on top of auth, which then sends its emails through them.
async function checkJobs(dir: string, stack: string): Promise<void> {
  for (const selected of stack === 'nextjs' ? [['always-on'], ['serverless']] : [['always-on']]) {
    // the other setup of Next.js, which does not go together with it
    await rm(path.join(dir, 'src/instrumentation.ts'), { force: true })
    const ctx = { ...(await detect(dir)), supports: ['feature-blocks' as const] }
    const config = createJobsPlanConfig(ctx, selected)
    if (config._unsupportedReasons) throw new Error(config._unsupportedReasons.join('\n'))
    for (const file of (await buildPlan(ctx, config, selected)).filesToCreate) await put(dir, file.path, file.content!)
    // what `sedim add` does for the modules that are there already
    const auth = await buildPlan(ctx, createAuthPlanConfig(ctx, features as never), features)
    for (const file of auth.filesToCreate) if (/auth\/(links|jobs)\.ts$/.test(file.path)) await put(dir, file.path, file.content!)
    if (!(await readFile(path.join(dir, 'src/sedim/auth/links.ts'), 'utf8')).includes('jobs.add')) throw new Error('auth is not connected with jobs')
    if (stack === 'prisma') {
      await addToPrisma(dir, await readFile(path.join(dir, 'src/sedim/jobs/schema.prisma'), 'utf8'))
      await run('npx', ['prisma', 'db', 'push'], { cwd: dir, env: prismaEnv })
    }
    await run('npx', ['tsc', '--noEmit'], { cwd: dir }).catch(err => {
      throw new Error(`jobs with ${selected.join(', ')}\n${err.stdout}`)
    })
    if (stack === 'prisma') await run('npx', ['tsx', '--test', 'src/sedim/jobs/check.ts'], { cwd: dir, env: prismaEnv })
  }
}

// Notifications go on top of everything, with each choice, and then chat and jobs use them.
async function checkNotifications(dir: string, stack: string): Promise<void> {
  const ctx = { ...(await detect(dir)), supports: ['feature-blocks' as const] }
  const plans = {
    chat: (selected: string[]) => createChatPlanConfig(ctx, selected),
    jobs: (selected: string[]) => createJobsPlanConfig(ctx, selected),
  }
  for (const selected of [['own-users', 'email', 'push', 'headless'], ['own-users', 'headless'], ['sedim-auth', 'push', 'headless'], ['sedim-auth', 'email', 'headless'], ['sedim-auth', 'email', 'push', 'styled']]) {
    await rm(path.join(dir, 'src/sedim/notifications'), { recursive: true, force: true })
    const config = createNotificationsPlanConfig(ctx, selected)
    if (config._unsupportedReasons) throw new Error(config._unsupportedReasons.join('\n'))
    for (const file of (await buildPlan(ctx, config, selected)).filesToCreate) await put(dir, file.path, file.content!)
    // what `sedim add` does for the modules that are there already
    for (const [name, chosen] of [['chat', ['single-server', 'headless', 'sedim-auth']], ['jobs', ['always-on']]] as const) {
      const other = await buildPlan(ctx, plans[name]([...chosen]), [...chosen])
      for (const file of other.filesToCreate) if (file.path.endsWith(`${name}/links.ts`)) await put(dir, file.path, file.content!)
      const isConnected = (await readFile(path.join(dir, `src/sedim/${name}/links.ts`), 'utf8')).includes('../notifications/')
      if (isConnected !== (selected.includes('push') || (name === 'jobs' && selected.includes('email')))) throw new Error(`${name} and notifications with ${selected.join(', ')}: connected is ${isConnected}`)
    }
    await run('npx', ['tsc', '--noEmit'], { cwd: dir }).catch(err => {
      throw new Error(`notifications with ${selected.join(', ')}\n${err.stdout}`)
    })
  }
  if (stack !== 'prisma') return
  await addToPrisma(dir, await readFile(path.join(dir, 'src/sedim/notifications/schema.prisma'), 'utf8'))
  await run('npx', ['prisma', 'db', 'push'], { cwd: dir, env: prismaEnv })
  await run('npx', ['tsc', '--noEmit'], { cwd: dir })
  // the app that this starts is the one of the chat check, with these routes
  await put(dir, 'src/server.ts', server.replace("import { chatRouter } from './sedim/chat'\n", "import { chatRouter } from './sedim/chat'\nimport { notificationsRouter } from './sedim/notifications'\n").replace("app.use('/chat', chatRouter)", "app.use('/chat', chatRouter)\napp.use('/notifications', notificationsRouter)").replace('4399', 'process.env.PORT'))
  const pkgPath = path.join(dir, 'package.json')
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  await write(pkgPath, JSON.stringify({ ...pkg, scripts: { start: 'tsx src/server.ts' } }))
  await run('npx', ['tsx', '--test', 'src/sedim/notifications/check.ts'], { cwd: dir, env: { ...prismaEnv, AUTH_SECRET: 'x'.repeat(32) } })
}

// Uploads go on top of everything too. With a bucket, chat keeps its attachments there.
async function checkUploads(dir: string, stack: string): Promise<void> {
  const ctx = { ...(await detect(dir)), supports: ['feature-blocks' as const] }
  const plans = {
    chat: (selected: string[]) => createChatPlanConfig(ctx, selected),
    jobs: (selected: string[]) => createJobsPlanConfig(ctx, selected),
  }
  await run('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', '--prefer-offline', 'aws4fetch@1'], { cwd: dir })
  for (const selected of [['own-users', 's3', 'headless'], ['sedim-auth', 's3', 'styled'], ['own-users', 'disk', 'headless'], ['sedim-auth', 'disk', 'styled']]) {
    await rm(path.join(dir, 'src/sedim/uploads'), { recursive: true, force: true })
    const config = createUploadsPlanConfig(ctx, selected)
    if (config._unsupportedReasons) throw new Error(config._unsupportedReasons.join('\n'))
    for (const file of (await buildPlan(ctx, config, selected)).filesToCreate) await put(dir, file.path, file.content!)
    for (const [name, chosen] of [['chat', ['single-server', 'headless', 'sedim-auth']], ['jobs', ['always-on']]] as const) {
      const other = await buildPlan(ctx, plans[name]([...chosen]), [...chosen])
      for (const file of other.filesToCreate) if (file.path.endsWith(`${name}/links.ts`)) await put(dir, file.path, file.content!)
      const isConnected = (await readFile(path.join(dir, `src/sedim/${name}/links.ts`), 'utf8')).includes('../uploads/')
      if (isConnected !== (name === 'jobs' || selected.includes('s3'))) throw new Error(`${name} and uploads with ${selected.join(', ')}: connected is ${isConnected}`)
    }
    await run('npx', ['tsc', '--noEmit'], { cwd: dir }).catch(err => {
      throw new Error(`uploads with ${selected.join(', ')}\n${err.stdout}`)
    })
  }
  if (stack !== 'prisma') return
  await addToPrisma(dir, await readFile(path.join(dir, 'src/sedim/uploads/schema.prisma'), 'utf8'))
  await run('npx', ['prisma', 'db', 'push'], { cwd: dir, env: prismaEnv })
  await run('npx', ['tsc', '--noEmit'], { cwd: dir })
  const entry = path.join(dir, 'src/server.ts')
  await write(entry, (await readFile(entry, 'utf8')).replace("import { chatRouter }", "import { uploadsRouter } from './sedim/uploads'\nimport { chatRouter }").replace("app.use('/chat', chatRouter)", "app.use('/chat', chatRouter)\napp.use('/uploads', uploadsRouter)"))
  await run('npx', ['tsx', '--test', 'src/sedim/uploads/check.ts'], { cwd: dir, env: { ...prismaEnv, AUTH_SECRET: 'x'.repeat(32) } })
}

// Payments go on top of everything, and auth, jobs and notifications connect with them.
async function checkPayments(dir: string, stack: string): Promise<void> {
  const ctx = { ...(await detect(dir)), supports: ['feature-blocks' as const] }
  await run('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', '--prefer-offline', 'stripe@23'], { cwd: dir })
  const plans = {
    auth: () => buildPlan(ctx, createAuthPlanConfig(ctx, features as never), features),
    jobs: () => buildPlan(ctx, createJobsPlanConfig(ctx, ['always-on']), ['always-on']),
    notifications: () => buildPlan(ctx, createNotificationsPlanConfig(ctx, ['sedim-auth', 'email', 'push', 'styled']), ['sedim-auth', 'email', 'push', 'styled']),
  }
  for (const selected of [['own-users', 'headless'], ['sedim-auth', 'styled']]) {
    await rm(path.join(dir, 'src/sedim/payments'), { recursive: true, force: true })
    await rm(path.join(dir, 'src/sedim/payment-users.ts'), { force: true })
    const config = createPaymentsPlanConfig(ctx, selected)
    if (config._unsupportedReasons) throw new Error(config._unsupportedReasons.join('\n'))
    for (const file of (await buildPlan(ctx, config, selected)).filesToCreate) await put(dir, file.path, file.content!)
    for (const [name, plan] of Object.entries(plans)) {
      for (const file of (await plan()).filesToCreate) if (file.path.endsWith(`${name}/links.ts`)) await put(dir, file.path, file.content!)
      const isConnected = /payments[/.]/.test(await readFile(path.join(dir, `src/sedim/${name}/links.ts`), 'utf8'))
      if (isConnected !== (name !== 'auth' || selected.includes('sedim-auth'))) throw new Error(`${name} and payments with ${selected.join(', ')}: connected is ${isConnected}`)
    }
    await run('npx', ['tsc', '--noEmit'], { cwd: dir }).catch(err => {
      throw new Error(`payments with ${selected.join(', ')}\n${err.stdout}`)
    })
  }
  if (stack !== 'prisma') return
  await addToPrisma(dir, await readFile(path.join(dir, 'src/sedim/payments/schema.prisma'), 'utf8'))
  await run('npx', ['prisma', 'db', 'push'], { cwd: dir, env: prismaEnv })
  const entry = path.join(dir, 'src/server.ts')
  await write(entry, (await readFile(entry, 'utf8')).replace("import { chatRouter }", "import { paymentsRouter } from './sedim/payments'\nimport { chatRouter }").replace('express()', "express()\napp.use('/payments/webhook', paymentsRouter)").replace("app.use('/chat', chatRouter)", "app.use('/chat', chatRouter)\napp.use('/payments', paymentsRouter)"))
  await run('npx', ['tsc', '--noEmit'], { cwd: dir })
  await run('npx', ['tsx', '--test', 'src/sedim/payments/check.ts'], { cwd: dir, env: { ...prismaEnv, AUTH_SECRET: 'x'.repeat(32) } })
}

const server = `import express from 'express'
import { authRouter } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(express.json())
app.use('/auth', authRouter)
app.use('/chat', chatRouter)
app.listen(4399, () => console.log('ready'))
`

/** Runs the app with Prisma and lets two people chat over HTTP. */
async function runChat(dir: string): Promise<void> {
  await addToPrisma(dir, await readFile(path.join(dir, 'src/sedim/chat/schema.prisma'), 'utf8'))
  await run('npx', ['prisma', 'db', 'push'], { cwd: dir, env: prismaEnv })
  await put(dir, 'src/server.ts', server)
  const app = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: dir, env: { ...prismaEnv, AUTH_SECRET: 'x'.repeat(32) }, stdio: ['ignore', 'pipe', 'inherit'] })
  try {
    await once(app.stdout, 'data')
    const flow = path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-flow.ts')
    await run('npx', ['tsx', flow, 'http://127.0.0.1:4399/auth', 'http://127.0.0.1:4399/chat'])
  } finally {
    app.kill()
  }
}

async function put(dir: string, name: string, content: string): Promise<void> {
  await mkdir(path.dirname(path.join(dir, name)), { recursive: true })
  await write(path.join(dir, name), content)
}

async function check(stack: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `sedim-${stack}-`))
  try {
    await makeProject(stack, dir)
    const ctx = await detect(dir)
    if (ctx.framework.value !== (stack === 'prisma' ? 'express' : stack)) throw new Error(`detected ${ctx.framework.value}, not ${stack}`)
    const plan = await buildPlan(ctx, createAuthPlanConfig(ctx, features as never), features)
    for (const file of plan.filesToCreate) await writeFile(dir, file)
    // emailed links and OAuth callbacks are built from this path, so it must be where the routes are
    const config = await readFile(path.join(dir, 'src/sedim/auth/config.ts'), 'utf8')
    if (!config.includes(`basePath: '${stack === 'nextjs' ? '/api/auth' : '/auth'}'`)) throw new Error('config.ts has the wrong basePath')
    const pkgPath = path.join(dir, 'package.json')
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
    for (const dep of [...plan.dependenciesToInstall, ...plan.devDependenciesToInstall]) {
      const at = dep.lastIndexOf('@')
      const [name, version] = at > 0 ? [dep.slice(0, at), dep.slice(at + 1)] : [dep, 'latest']
      if (!pkg.devDependencies?.[name]) pkg.dependencies[name] ??= version
    }
    await write(pkgPath, JSON.stringify(pkg))
    await run('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', '--prefer-offline'], { cwd: dir })
    if (stack === 'prisma') await setUpPrisma(dir)
    await run('npx', ['tsc', '--noEmit'], { cwd: dir })
    if (stack === 'prisma') await run('npx', ['tsx', 'src/flow.ts'], { cwd: dir, env: prismaEnv })
    if (stack !== 'prisma') await checkCombinations(dir, ctx)
    await checkChat(dir)
    if (stack === 'prisma') await runChat(dir)
    await checkJobs(dir, stack)
    await checkNotifications(dir, stack)
    await checkUploads(dir, stack)
    await checkPayments(dir, stack)
    return `${stack}: ${plan.filesToCreate.length} files, compiles${stack === 'prisma' ? ', all login and chat flows work' : ''}`
  } catch (err) {
    process.exitCode = 1
    const { stdout, stderr, message, code, signal } = err as { stdout?: string; stderr?: string; message: string; code?: unknown; signal?: unknown }
    return `${stack}: FAILED\n${[stdout, stderr].filter(Boolean).join('\n') || `${message}(exit ${code ?? signal})`}`
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const wanted = process.argv.slice(2)
const stacks = wanted.length > 0 ? wanted : ['nextjs', 'express', 'hono', 'fastify', 'prisma']
for (const line of await Promise.all(stacks.map(check))) console.log(line)
