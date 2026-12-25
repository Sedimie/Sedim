// src/sedim/testing.ts
// Starts your real app on a free port and signs people up, for your own tests. The recipe is in auth/AGENTS.md.
// #if sqlite
// Every start gets a new, empty database.
// #endif
// #if postgres | mysql | mongodb
// It uses DATABASE_URL and updates what is there, so point that to a test database.
// #endif

import { execSync, spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
// #if d1
import { writeFileSync } from 'node:fs'
import { createServer as createOutbox } from 'node:http'
// #endif
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

const AUTH = '{{API_BASE_PATH}}'
// #if nextjs
const START = 'npm run dev'
// #endif
// #if express | hono | fastify
// #if server
const START = 'npm start'
// #endif
// #endif
// #if d1
const START = 'npx wrangler dev'
// #endif

export interface Answer {
  status: number
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests read answers of every shape
  body: any
}

/** One browser: keeps its cookies and sends the CSRF token. */
export class Person {
  private cookies = new Map<string, string>()
  private csrf = ''

  constructor(readonly base: string) {}

  async request(method: string, url: string, body?: unknown, headers?: Record<string, string>): Promise<Answer> {
    if (url.startsWith(AUTH) && method !== 'GET' && !this.csrf) this.csrf = (await this.get(`${AUTH}/csrf-token`)).body.token
    // as in a browser: a DELETE without a body has no content type
    const sends = method !== 'GET' && (method !== 'DELETE' || body !== undefined)
    const res = await fetch(this.base + url, {
      method,
      redirect: 'manual',
      headers: {
        cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        ...(sends && { 'content-type': 'application/json' }),
        'x-csrf-token': this.csrf,
        ...headers,
      },
      ...(sends && { body: headers ? String(body) : JSON.stringify(body ?? {}) }),
    })
    for (const cookie of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie) ?? []
      if (name) this.cookies.set(name, value ?? '')
    }
    const text = await res.text()
    try {
      return { status: res.status, body: JSON.parse(text) }
    } catch {
      return { status: res.status, body: text }
    }
  }

  get = (url: string) => this.request('GET', url)
  post = (url: string, body?: unknown) => this.request('POST', url, body)
  patch = (url: string, body?: unknown) => this.request('PATCH', url, body)
  delete = (url: string) => this.request('DELETE', url)

  /** Sends the bytes of a file, as chat takes them. */
  upload = (url: string, name: string, content: string) =>
    this.request('POST', url, content, { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name) })

  /** Opens a stream of server-sent events. What arrives is added to the list it returns. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- events have every shape
  async listen(url: string): Promise<any[]> {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
    const res = await fetch(this.base + url, { headers: { cookie } })
    if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the same
    const events: any[] = []
    void (async () => {
      let rest = ''
      const decoder = new TextDecoder()
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        const lines = (rest + decoder.decode(part, { stream: true })).split('\n')
        rest = lines.pop() ?? ''
        for (const line of lines) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)))
      }
    })().catch(() => {}) // the app stopped
    return events
  }
}

const freePort = () =>
  new Promise<number>(resolve => {
    const server = createServer().listen(0, () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })

/** `command` starts the app, which has to listen on PORT. */
export async function startApp({ env = {}, command = START }: { env?: Record<string, string>; command?: string } = {}) {
  const port = await freePort()
  const base = `http://localhost:${port}`
  const dir = mkdtempSync(path.join(tmpdir(), 'app-test-'))
  const outbox = mkdtempSync(path.join(dir, 'mail-'))
  const all: NodeJS.ProcessEnv = {
    ...process.env,
    AUTH_SECRET: 'only-for-tests-only-for-tests-only-for-tests',
    APP_URL: base,
    // #if sqlite
    DATABASE_URL: `file:${path.join(dir, 'test.db')}`,
    // #endif
    ...env,
    PORT: String(port),
    SEDIM_TEST_OUTBOX: outbox,
    CHAT_FILES_DIR: path.join(dir, 'chat-files'),
    UPLOADS_DIR: path.join(dir, 'upload-files'),
  }
  // #if d1
  // a Worker cannot write files here, so it sends its emails to this
  let mails = 0
  const post = createOutbox(async (req, res) => {
    let mail = ''
    for await (const part of req) mail += part
    writeFileSync(path.join(outbox, `${String(++mails).padStart(6, '0')}.json`), mail)
    res.end()
  })
  await new Promise<void>(resolve => post.listen(0, '127.0.0.1', resolve))
  const address = post.address()
  const vars = { AUTH_SECRET: all['AUTH_SECRET'], APP_URL: base, ...env, SEDIM_TEST_OUTBOX: `http://127.0.0.1:${typeof address === 'object' && address?.port}` }
  command += ` --port ${port} --persist-to "${dir}"${Object.entries(vars).map(([name, value]) => ` --var "${name}:${value}"`).join('')}`
  execSync(`npx wrangler d1 migrations apply {{D1}} --local --persist-to "${dir}"`, { env: { ...all, CI: '1' }, stdio: ['ignore', 'ignore', 'pipe'] })
  // #endif
  // #if server
  // #if drizzle
  execSync('npx drizzle-kit push --force', { env: all, stdio: ['ignore', 'ignore', 'pipe'] })
  // #endif
  // #if prisma
  execSync('npx prisma db push', { env: all, stdio: ['ignore', 'ignore', 'pipe'] })
  // #endif
  // #endif

  const unix = process.platform !== 'win32'
  const app = spawn(command, { env: all, shell: true, detached: unix, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [app.stdout, app.stderr]) stream.on('data', data => (log += data))
  const stop = () => {
    // #if d1
    post.close()
    // #endif
    // the command starts other processes, and all of them have to end
    try {
      if (unix) process.kill(-app.pid!, 'SIGKILL')
      else execSync(`taskkill /pid ${app.pid} /t /f`, { stdio: 'ignore' })
    } catch {
      // it has ended already
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }

  for (let i = 0; !(await fetch(`${base}${AUTH}/csrf-token`).then(r => r.ok, () => false)); i++) {
    if (i === 150 || app.exitCode !== null) {
      stop()
      throw new Error(`The app did not start:\n${log.slice(-2000)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }

  return {
    stop,
    /** What the app printed so far. */
    log: () => log,
    visitor: () => new Person(base),
    /** The emails auth sent to this address, oldest first. While testing they are not really sent. */
    mails: (to: string): { to: string; subject: string; text: string }[] =>
      readdirSync(outbox).filter(file => file.endsWith('.json')).sort().map(file => JSON.parse(readFileSync(path.join(outbox, file), 'utf8'))).filter(mail => mail.to === to),
    // #if email-password
    /** Someone who just signed up. `more` goes along with the request, for your rules. */
    signUp: async (email: string, more: Record<string, unknown> = {}) => {
      const person = new Person(base)
      const answer = await person.post(`${AUTH}/signup`, { email, password: 'correct horse battery', ...more })
      if (answer.status !== 201) throw new Error(`signup: ${answer.status} ${JSON.stringify(answer.body)}\n${log.slice(-1000)}`)
      return person
    },
    // #endif
  }
}
