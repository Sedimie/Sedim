// src/sedim/notifications/service.ts
// The rules of notifications: who gets what, and where.

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
// #if email
import { type Email, writeEmail } from './email.js'
// #endif
// #if push
import type { Push, PushNotice } from './push.js'
// #endif
import type { Channel, Notification, NotificationsDb, Place, Setting } from './types.js'

export const PAGE_SIZE = 30
const HOUR = 3_600_000
const PEOPLE_AT_ONCE = 500
const TASKS_AT_ONCE = 10
/** What this app can use. */
const CHANNELS: Channel[] = [
  'inbox',
  // #if email
  'email',
  // #endif
  // #if push
  'push',
  // #endif
]

export interface Kind {
  /** What people read in their settings. */
  label: string
  /** Where it goes. Default: everywhere. */
  channels?: Channel[]
  /** Channels that people have to turn on first. */
  off?: Channel[]
  /** Nobody can turn it off, for what people must know, such as a failed payment. */
  required?: boolean
}
export type Kinds = Record<string, Kind>

export interface Message {
  /** Ids of users. */
  to: string | string[]
  title: string
  body?: string
  /** What a click opens: a path of your app, or an https address. */
  url?: string
  /** With the same key it is in the inbox once per person, also when your code runs twice. */
  key?: string
  /** On phones and computers, a newer one with the same tag takes the place of the older one. */
  tag?: string
  /** The page at `url` shows it by itself, so push makes no sound while someone looks at it. */
  live?: boolean
}

// #if email | push
/** One email, or one push to several people. */
export type Task =
  // #if email
  | { channel: 'email'; userId: string; kind: string; title: string; body: string; url: string | null }
  // #endif
  // #if push
  | { channel: 'push'; kind: string; to: string[]; notice: PushNotice; only?: string }
  // #endif

// #endif
export interface NotificationsConfig<K extends Kinds = Kinds> {
  db: NotificationsDb
  kinds: K
  /** Signs the links that stop emails. */
  secret: string
  /** The address of your app, for links in emails. */
  siteUrl: string
  /** The path the routes are mounted at. */
  basePath: string
  /** Older ones are removed. Default 90. */
  keepDays?: number
  // #if email
  findUserById(id: string): Promise<{ email: string } | null>
  /** Throws if it could not be sent. */
  sendEmail(email: Email): Promise<unknown>
  // #endif
  // #if push
  push: Push
  // #endif
  // #if email | push
  /** Stores the work and does it later with `deliver`. Without it, this server does it now, once. */
  queue?: ((task: Task, key: string) => Promise<unknown>) | undefined
  // #endif
}

export class NotificationError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code)
  }
}

/** Vercel freezes a function once it has answered. This asks it to wait for work that is still going on. */
function keepAlive(work: Promise<unknown>): void {
  type Vercel = { get?(): { waitUntil?(work: Promise<unknown>): void } | undefined }
  const vercel = (globalThis as Record<symbol, unknown>)[Symbol.for('@vercel/request-context')] as Vercel | undefined
  vercel?.get?.()?.waitUntil?.(work)
}

const inBackground = (what: string, work: Promise<unknown>) => keepAlive(work.catch(err => console.error(`[sedim/notifications] ${what}:`, err)))
// #if email | push
/** Node takes an empty one without an error, and then everybody could make the same keys. */
export function needSecret(secret: string | undefined): string {
  if (!secret) throw new Error('Notifications need a secret. Is it missing in your environment variables?')
  return secret
}
// #endif
const idOf = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
// Postgres cannot store the zero character
const clean = (text: string, max: number) => text.replaceAll('\0', '').trim().slice(0, max)

export function createNotifications<const K extends Kinds>(config: NotificationsConfig<K>) {
  const { db, keepDays = 90 } = config
  const kinds: Kinds = config.kinds
  const kindOf = (name: string) => (Object.hasOwn(kinds, name) ? kinds[name] : undefined)
  const channelsOf = (kind: Kind) => CHANNELS.filter(channel => kind.channels?.includes(channel) ?? true)

  /** `settings` are those of one person for this kind. */
  function isOn(kind: Kind, channel: Channel, settings: Setting[]): boolean {
    if (kind.required) return true
    return settings.find(s => s.channel === channel)?.isOn ?? !kind.off?.includes(channel)
  }

  /** The content can come from other people, and "javascript:..." must not become a link. */
  function checkUrl(url: string): string {
    const target = URL.canParse(url, config.siteUrl) ? new URL(url, config.siteUrl) : null
    const isPath = url.startsWith('/') && target?.origin === new URL(config.siteUrl).origin
    if (!isPath && !/^https?:\/\//i.test(url)) throw new Error(`"url" has to be a path such as /posts/1, or start with https://. It is "${url}"`)
    return url
  }

  let cleanedAt = 0
  function cleanUp(): void {
    if (Date.now() - cleanedAt < HOUR) return
    cleanedAt = Date.now()
    inBackground('old ones could not be removed', db.removeBefore(new Date(Date.now() - keepDays * 24 * HOUR)))
  }

  // #if email | push
  /** Sends one email or push. Throws if it is worth another try. */
  async function deliver(task: Task, key: string): Promise<void> {
    const kind = kindOf(task.kind)
    if (!kind) return
    // it can have waited for hours, and been turned off meanwhile
    const stillWants = async (people: string[]) => {
      const settings = kind.required ? [] : await db.listSettings(people, task.kind)
      return people.filter(id => isOn(kind, task.channel, settings.filter(s => s.userId === id)))
    }
    // #if email
    if (task.channel === 'email') {
      if ((await stillWants([task.userId])).length === 0) return
      const person = await config.findUserById(task.userId)
      if (!person) return // the account was deleted
      const site = new URL(config.siteUrl)
      const stop = `${site.origin}${config.basePath}/unsubscribe?token=${tokenOf(task.userId, task.kind)}`
      const { title, body } = task
      await config.sendEmail(writeEmail({ to: person.email, title, body, url: task.url && new URL(task.url, site).href, label: kind.label, stopUrl: kind.required ? null : stop }))
      return
    }
    // #endif
    // #if push
    const failed = await config.push.notify(await stillWants(task.to), task.notice, { only: task.only })
    if (failed.length === 0) return
    if (task.only || !config.queue) throw new Error(`The push service did not take it for ${failed.length} devices`)
    // each by itself from now on, so the others do not get it again
    for (const { userId, endpoint } of failed) await config.queue({ ...task, to: [userId], only: endpoint }, `${key} ${endpoint}`)
    // #endif
  }

  // #endif
  // #if email
  const signatureOf = (text: string) => createHmac('sha256', needSecret(config.secret)).update(`sedim-unsubscribe:${text}`).digest('base64url')
  function tokenOf(userId: string, kind: string): string {
    const text = Buffer.from(JSON.stringify([userId, kind])).toString('base64url')
    return `${text}.${signatureOf(text)}`
  }
  function readToken(token: string): { userId: string; name: string; kind: Kind } {
    const [text = '', signature = ''] = token.split('.')
    const [given, right] = [Buffer.from(signature), Buffer.from(signatureOf(text))]
    if (given.length !== right.length || !timingSafeEqual(given, right)) throw new NotificationError(400, 'bad-link')
    const [userId, name] = JSON.parse(Buffer.from(text, 'base64url').toString()) as [string, string]
    const kind = kindOf(name)
    if (!kind) throw new NotificationError(404, 'not-found')
    return { userId, name, kind }
  }

  // #endif
  return {
    /** Once this returns, it is in every inbox. */
    async send(name: keyof K & string, message: Message): Promise<void> {
      const kind = kindOf(name)
      if (!kind) throw new Error(`There is no kind of notification "${name}". Add it in kinds.ts`)
      const title = clean(message.title, 200)
      if (!title) throw new Error('A notification needs a title')
      const body = clean(message.body ?? '', 5000)
      const url = message.url === undefined ? null : checkUrl(message.url)
      const sendId = message.key === undefined ? randomUUID() : idOf(name, message.key)
      // sorted, so the same people give the same key below
      const people = [...new Set([message.to].flat())].sort()
      const channels = channelsOf(kind)
      // #if email | push
      const tasks: [Task, string][] = []
      // #endif

      for (let i = 0; i < people.length; i += PEOPLE_AT_ONCE) {
        const some = people.slice(i, i + PEOPLE_AT_ONCE)
        const settings = kind.required ? [] : await db.listSettings(some, name)
        const wanting = (channel: Channel) => (channels.includes(channel) ? some.filter(id => isOn(kind, channel, settings.filter(s => s.userId === id))) : [])

        const inbox = wanting('inbox').map(userId => ({ id: idOf(sendId, userId), userId, kind: name, title, body, url, createdAt: new Date(), readAt: null }))
        if (inbox.length > 0) await db.add(inbox)
        // #if email
        for (const userId of wanting('email')) tasks.push([{ channel: 'email', userId, kind: name, title, body, url }, idOf(sendId, userId)])
        // #endif
        // #if push
        const byPush = wanting('push')
        const to = byPush.length > 0 ? [...new Set((await db.listPushDevices(byPush)).map(d => d.userId))] : []
        const notice = { title, body, url: url ?? '/', tag: message.tag ?? sendId, ...(message.live && { live: true }) }
        if (to.length > 0) tasks.push([{ channel: 'push', kind: name, to, notice }, idOf(sendId, ...some)])
        // #endif
      }
      cleanUp()
      // #if email | push

      const { queue } = config
      const all = async (work: (task: Task, key: string) => Promise<unknown>) => {
        for (let i = 0; i < tasks.length; i += TASKS_AT_ONCE) await Promise.all(tasks.slice(i, i + TASKS_AT_ONCE).map(task => work(...task)))
      }
      if (queue) await all(queue)
      // shortcut: tried once by this server, and lost if it stops. Install the module jobs when that matters
      else inBackground('sending failed', all((task, key) => deliver(task, key).catch(err => console.error(`[sedim/notifications] ${task.channel} failed:`, err))))
      // #endif
    },

    /** One page of the inbox. Pass `next` as `before` for older ones. */
    async list(userId: string, before?: string): Promise<{ notifications: Omit<Notification, 'userId'>[]; unread: number; next: string | null }> {
      let place: Place | undefined
      if (before !== undefined) {
        const [, time, id] = /^(\d{1,15})_([\w-]{1,64})$/.exec(before) ?? []
        if (!time || !id) throw new NotificationError(400, 'bad-request')
        place = { createdAt: new Date(Number(time)), id }
      }
      const [page, unread] = await Promise.all([db.list(userId, PAGE_SIZE, place), db.countUnread(userId)])
      const last = page.length === PAGE_SIZE ? page.at(-1) : undefined
      return { notifications: page.map(({ userId: _, ...rest }) => rest), unread, next: last ? `${last.createdAt.getTime()}_${last.id}` : null }
    },

    /** Some by their ids, or everything up to a time, so that what arrives meanwhile stays unread. */
    async markRead(userId: string, which: { ids: string[] } | { until: Date }): Promise<void> {
      await db.markRead(userId, which)
    },

    /** Every kind with its channels, and whether each one is on. */
    async settings(userId: string) {
      const settings = await db.listSettings([userId])
      return Object.entries(kinds).flatMap(([name, kind]) => {
        const own = settings.filter(s => s.kind === name)
        const channels = channelsOf(kind).map(channel => ({ channel, isOn: isOn(kind, channel, own) }))
        return channels.length > 0 ? [{ kind: name, label: kind.label, required: kind.required === true, channels }] : []
      })
    },

    async setSetting(userId: string, name: string, channel: string, on: boolean): Promise<void> {
      const kind = kindOf(name)
      const known = kind && channelsOf(kind).find(c => c === channel)
      if (!known) throw new NotificationError(404, 'not-found')
      if (kind.required) throw new NotificationError(403, 'required')
      await db.saveSetting({ userId, kind: name, channel: known, isOn: on })
    },

    /** Call it when an account is deleted. Emails that still wait are not sent then. */
    removeUser: (userId: string): Promise<void> => db.removeUser(userId),
    // #if email

    /** What the link at the end of an email stops. With `isSure` it does. */
    async unsubscribe(token: string, isSure: boolean): Promise<string> {
      const { userId, name, kind } = readToken(token)
      if (isSure && !kind.required) await db.saveSetting({ userId, kind: name, channel: 'email', isOn: false })
      return kind.label
    },
    // #endif
    // #if email | push
    deliver,
    // #endif
    // #if push
    push: config.push,
    // #endif
  }
}

export type Notifications = ReturnType<typeof createNotifications>
