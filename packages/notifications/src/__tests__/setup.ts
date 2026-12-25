import { randomBytes } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@libsql/client'
import { generateDrizzleJson, generateMigration, generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api'
import { drizzle as libsql } from 'drizzle-orm/libsql'
import { drizzle as pglite } from 'drizzle-orm/pglite'
import { vi } from 'vitest'
import type { Email } from '../email'
import { createNotificationsHandler } from '../handler'
import { createPush, type PushNotice, vapidKeys } from '../push'
import * as sqliteSchema from '../schema'
import * as pgSchema from '../schema-pg'
import { createNotifications, type Kinds, type NotificationsConfig, type Task } from '../service'
import type { NotificationsDb } from '../types'

export type Dialect = 'sqlite' | 'postgres'

/** The same queries on the dialect's own schema, as after an install. */
export async function makeDb(dialect: Dialect): Promise<NotificationsDb> {
  vi.resetModules()
  if (dialect === 'sqlite') {
    const { createNotificationsDb } = await import('../db-drizzle')
    const client = createClient({ url: ':memory:' })
    for (const statement of await generateSQLiteMigration(await generateSQLiteDrizzleJson({}), await generateSQLiteDrizzleJson({ ...sqliteSchema }))) await client.execute(statement)
    return createNotificationsDb(libsql(client))
  }
  vi.doMock('../schema.js', () => pgSchema)
  const { createNotificationsDb } = await import('../db-drizzle')
  vi.doUnmock('../schema.js')
  const client = new PGlite()
  for (const statement of await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ ...pgSchema }))) await client.exec(statement)
  return createNotificationsDb(pglite(client) as never)
}

export const KINDS = {
  comment: { label: 'Comments <3' },
  news: { label: 'News', channels: ['email'], off: ['email'] },
  bill: { label: 'Failed payments', required: true },
  chat: { label: 'Chat', channels: ['push'] },
} satisfies Kinds

const receiver = vapidKeys('a browser').publicKey
export const subscription = (name: string) => ({ endpoint: `https://fcm.googleapis.com/send/${name}`, keys: { p256dh: receiver, auth: randomBytes(16).toString('base64url') } })

export function makeApp(db: NotificationsDb, options: Partial<NotificationsConfig> = {}) {
  const emails: Email[] = []
  const pushed: (PushNotice & { device: string })[] = []
  /** Push services that are away. */
  const down = new Set<string>()
  const site = { secret: 's', siteUrl: 'https://app.example' }
  const notifications = createNotifications({
    db,
    kinds: KINDS,
    ...site,
    basePath: '/notifications',
    findUserById: async id => (id.startsWith('gone') ? null : { email: `${id}@x.io` }),
    sendEmail: async email => void emails.push(email),
    push: createPush({
      db,
      ...site,
      sessionOf: async request => request.headers.get('x-user'),
      isLive: async () => true,
      send: async (device, notice) => {
        const name = device.endpoint.split('/').at(-1)!
        if (down.has(name)) throw new Error('away')
        pushed.push({ device: name, ...notice })
      },
    }),
    ...(options as object),
  })
  const handler = createNotificationsHandler({ notifications, basePath: '/notifications', getUserId: async request => request.headers.get('x-user') })
  async function call(user: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await handler(
      new Request(`http://localhost/notifications${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(user && { 'x-user': user }), ...headers },
        ...(method !== 'GET' && { body: typeof body === 'string' ? body : JSON.stringify(body ?? {}) }),
      }),
    )
    const text = await response.text()
    // biome-ignore lint/suspicious/noExplicitAny: test answers are read freely
    return { status: response.status, body: (text.startsWith('{') ? JSON.parse(text) : text) as any }
  }
  const titles = async (user: string) => (await call(user, 'GET', '')).body.notifications.map((n: { title: string }) => n.title) as string[]
  return { notifications, call, titles, emails, pushed, down }
}

/** Work that waits, as the module jobs would keep it: the same key is taken once. */
export function makeQueue() {
  const waiting = new Map<string, Task>()
  return { waiting, queue: async (task: Task, key: string) => void (waiting.has(key) || waiting.set(key, task)) }
}

export const soon = () => new Promise(resolve => setTimeout(resolve, 30))
