import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@libsql/client'
import { generateDrizzleJson, generateMigration, generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api'
import { drizzle as libsql } from 'drizzle-orm/libsql'
import { drizzle as pglite } from 'drizzle-orm/pglite'
import { vi } from 'vitest'
import { type Bus, MemoryBus } from '../bus'
import type { FileStore } from '../files'
import type { Push } from '../push'
import { type ChatConfig, createChatHandler } from '../handler'
import { type ChatRules, createChatService } from '../service'
import * as pgSchema from '../schema-pg'
import * as sqliteSchema from '../schema'
import type { ChatDb } from '../types'

export type Dialect = 'sqlite' | 'postgres'

/** The same queries on the dialect's own schema, as after an install. */
export async function makeDb(dialect: Dialect): Promise<ChatDb> {
  vi.resetModules()
  if (dialect === 'sqlite') {
    const { createChatDb } = await import('../db-drizzle')
    const client = createClient({ url: ':memory:' })
    for (const statement of await generateSQLiteMigration(await generateSQLiteDrizzleJson({}), await generateSQLiteDrizzleJson({ ...sqliteSchema }))) {
      await client.execute(statement)
    }
    return createChatDb(libsql(client))
  }
  vi.doMock('../schema.js', () => pgSchema)
  const { createChatDb } = await import('../db-drizzle')
  vi.doUnmock('../schema.js')
  const client = new PGlite()
  for (const statement of await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ ...pgSchema }))) await client.exec(statement)
  return createChatDb(pglite(client) as never)
}

export const PEOPLE = ['ann', 'ben', 'cat', 'dan']

export function memoryFiles() {
  const kept = new Map<string, Uint8Array>()
  const store: FileStore = {
    save: async (id, bytes) => void kept.set(id, bytes),
    read: async id => kept.get(id) ?? null,
    remove: async id => void kept.delete(id),
  }
  return { kept, store }
}

export function makeApp(db: ChatDb, options: { files?: FileStore; sharedFiles?: FileStore; bus?: Bus; heartbeatMs?: number; rules?: ChatRules; push?: Push } = {}) {
  const signedOut = new Set<string>()
  const counts = new Map<string, number>()
  const person = (id: string) => (PEOPLE.includes(id) ? { id, name: id, email: `${id}@x.io` } : null)
  const config: ChatConfig = {
    db,
    ...(options.files && { files: options.files }),
    ...(options.sharedFiles && { sharedFiles: options.sharedFiles }),
    ...(options.push && { push: options.push }),
    bus: options.bus ?? new MemoryBus(),
    basePath: '/chat',
    ...(options.rules && { rules: options.rules }),
    heartbeatMs: options.heartbeatMs ?? 25_000,
    findUserById: async id => person(id),
    findUserByEmail: async email => person(email.split('@')[0]!),
    getUserId: async request => {
      const id = request.headers.get('x-user')
      return id && !signedOut.has(id) ? id : null
    },
    limit: async (key, max) => {
      counts.set(key, (counts.get(key) ?? 0) + 1)
      return counts.get(key)! <= max
    },
  }
  const handler = createChatHandler(config)
  const chat = createChatService(config)

  async function call(user: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await handler(
      new Request(`http://localhost/chat${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(user && { 'x-user': user }), ...headers },
        ...(method !== 'GET' && { body: typeof body === 'string' ? body : JSON.stringify(body ?? {}) }),
      }),
    )
    // biome-ignore lint/suspicious/noExplicitAny: test answers are read freely
    return { status: response.status, body: (await response.json()) as any }
  }

  /** Opens a stream and collects its events. */
  async function listen(user: string) {
    const abort = new AbortController()
    const response = await handler(new Request('http://localhost/chat/events', { headers: { 'x-user': user }, signal: abort.signal }))
    // biome-ignore lint/suspicious/noExplicitAny: test answers are read freely
    const events: any[] = []
    let ended = false
    const reading = (async () => {
      const decoder = new TextDecoder()
      for await (const part of response.body ?? []) {
        for (const line of decoder.decode(part).split('\n')) if (line.startsWith('data: {"')) events.push(JSON.parse(line.slice(6)))
      }
      ended = true
    })().catch(() => void (ended = true))
    return { status: response.status, events, isEnded: () => ended, stop: () => abort.abort(), reading }
  }

  let sent = 0
  const send = (user: string, conversation: string, body: string, clientId = `client-${++sent}`) =>
    call(user, 'POST', `/conversations/${conversation}/messages`, { body, clientId })
  const start = async (user: string, names: string[], title?: string) =>
    (await call(user, 'POST', '/conversations', { emails: names.map(n => `${n}@x.io`), ...(title && { title }) })).body.conversation

  return { handler, chat, call, listen, send, start, signedOut }
}

export const soon = () => new Promise(resolve => setTimeout(resolve, 20))
