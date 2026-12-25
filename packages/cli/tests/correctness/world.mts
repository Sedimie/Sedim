// What a module gets to test itself: random choices, people, and requests that can fail in every way.
import { type Running, type Random, sleep } from './app.mts'

/** What the tests of one module consist of. Add a file with one of these, and name it in run.mts. */
export interface Rules {
  /** Runs once, before anything breaks. */
  setup?(world: World): Promise<void>
  /** Picked at random, many at the same moment, while servers crash. The number says how often. */
  actions: Record<string, [often: number, act: (world: World) => Promise<void>]>
  /** Runs at the end, when everything works again. Calls `world.broken` for each rule that does not hold. */
  check(world: World): Promise<void>
}

export interface Answer {
  /** 0: no usable answer, so nobody knows if it happened. */
  status: number
  // biome-ignore lint/suspicious/noExplicitAny: answers are read freely
  body: any
}
export const ok = ({ status }: Answer) => status >= 200 && status < 400

/** One browser. */
export class Browser {
  cookies = new Map<string, string>()
  constructor(
    private world: World,
    /** For modules without Sedim auth. */
    private headers: Record<string, string> = {},
  ) {}

  async request(method: string, url: string, body?: unknown, { headers = {}, calm = this.world.calm } = {}): Promise<Answer> {
    const { random, app } = this.world
    if (method !== 'GET' && this.world.modules.includes('auth') && !this.cookies.has('csrf_token')) {
      const known = this.cookies.size
      await this.request('GET', '/auth/csrf-token', undefined, { calm: true })
      if (this.cookies.size === known) return { status: 0, body: null }
    }
    // the connection of the visitor is lost, before or after the server did the work
    const signal = calm || random() > 0.08 ? AbortSignal.timeout(20_000) : AbortSignal.timeout(1 + Math.floor(random() * 80))
    const raw = typeof body === 'string'
    try {
      const response = await fetch((await app.address()) + url, {
        method,
        redirect: 'manual',
        signal,
        headers: {
          ...this.identity(),
          ...(method !== 'GET' && { 'content-type': raw ? 'application/octet-stream' : 'application/json', 'x-csrf-token': this.cookies.get('csrf_token') ?? '' }),
          ...headers,
        },
        ...(method !== 'GET' && { body: raw ? body : JSON.stringify(body ?? {}) }),
      })
      const text = await response.text()
      for (const cookie of response.headers.getSetCookie()) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie) ?? []
        if (name && value) this.cookies.set(name, value)
        else if (name) this.cookies.delete(name)
      }
      // the database may have done it before the connection to it was lost
      if (response.status >= 500) return { status: 0, body: text }
      try {
        return { status: response.status, body: JSON.parse(text) }
      } catch {
        return { status: response.status, body: text }
      }
    } catch {
      return { status: 0, body: null }
    }
  }
  get = (url: string) => this.request('GET', url)
  post = (url: string, body?: unknown) => this.request('POST', url, body)

  /** What tells the server who this is. */
  identity = () => ({ cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '), ...this.headers })
  /** The same browser once more, for requests at the same moment. */
  copy(): Browser {
    const copy = new Browser(this.world, this.headers)
    copy.cookies = new Map(this.cookies)
    return copy
  }
}

export interface Person {
  id: string
  email: string
  browser: Browser
}

export class World {
  /** While true, no connection is lost on purpose. */
  calm = true
  readonly problems: string[] = []
  /** People that stay for the whole run, for modules that need several. */
  cast: Person[] = []
  readonly history: string[] = []
  private count = 0

  constructor(
    readonly app: Running,
    readonly random: Random,
    readonly modules: string[],
  ) {}

  broken(rule: string, detail: unknown): void {
    this.problems.push(`${rule}: ${JSON.stringify(detail)}`)
  }
  note(what: string, detail: unknown): void {
    this.history.push(`${new Date().toISOString()} ${what} ${JSON.stringify(detail)}`)
  }
  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.random() * list.length)]!
  }
  unique = (prefix: string) => `${prefix}${++this.count}`
  visitor = () => new Browser(this)

  /** Asks again until there is a clear answer, as a browser does. */
  async insist(ask: () => Promise<Answer>): Promise<Answer> {
    // Prisma uses lost connections for up to 15 seconds
    const end = Date.now() + 30_000
    for (;;) {
      const answer = await ask()
      if (answer.status !== 0 || Date.now() > end) return answer
      await sleep(this.random() * 200)
    }
  }

  async newPerson(): Promise<Person> {
    const name = this.unique('person')
    const email = `${name}@example.com`
    if (!this.modules.includes('auth')) return { id: name, email, browser: new Browser(this, { 'x-user': name }) }
    const browser = this.visitor()
    const { status, body } = await browser.post('/auth/signup', { email, password: 'correct horse battery' })
    if (status !== 201) throw new Error(`signup: ${status} ${JSON.stringify(body)}`)
    return { id: (await browser.get('/auth/session')).body.user.id, email, browser }
  }

  /** The tokens of all links that were sent to this address, oldest first. `about` is a text in the email. */
  tokens = (email: string, about = ''): string[] =>
    this.app.mails(email).filter(text => text.includes(about)).flatMap(text => /https?:\/\/\S+/.exec(text)?.[0] ?? []).flatMap(url => new URL(url).searchParams.get('token') ?? [])

  /** The newest one, once there are more than `known`. */
  async token(email: string, known = 0, about = ''): Promise<string | null> {
    await sleepUntil(() => this.tokens(email, about).length > known, 2000)
    // none if the server ended before it was sent
    return this.tokens(email, about).slice(known).at(-1) ?? null
  }
}

export async function sleepUntil(isTrue: () => boolean, ms: number): Promise<void> {
  for (const end = Date.now() + ms; !isTrue() && Date.now() < end; ) await sleep(20)
}
