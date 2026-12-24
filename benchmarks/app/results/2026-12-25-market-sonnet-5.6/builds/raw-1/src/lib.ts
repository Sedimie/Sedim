import { createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import type { Request } from 'express'

const secret = process.env['AUTH_SECRET']
if (!secret) throw new Error('AUTH_SECRET is not set')

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export const fail = (status: number, message: string): never => {
  throw new HttpError(status, message)
}

export function body(req: Request): Record<string, unknown> {
  const value: unknown = req.body
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function str(value: unknown, name: string): string {
  return typeof value === 'string' && value ? value : fail(400, `${name} is required`)
}

/** Length in characters, so that an emoji counts once. */
export const length = (value: string) => [...value].length

let lastTick = 0
/** Like Date.now(), but never the same twice, so "newest first" is well defined. */
export const tick = () => (lastTick = Math.max(Date.now(), lastTick + 1))

let queue: Promise<unknown> = Promise.resolve()
/** Runs one at a time. Enough for check-then-write on a single server. */
export function locked<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work)
  queue = result.catch(() => {})
  return result
}

export const randomToken = () => randomBytes(32).toString('base64url')

export const hmac = (purpose: string, value: string) =>
  createHmac('sha256', secret).update(`${purpose}:${value}`).digest('base64url')

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

const key = createHmac('sha256', secret).update('encryption').digest()

export function encrypt(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}

export function decrypt(sealed: string): string {
  const raw = Buffer.from(sealed, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 })
  decipher.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
}

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password, salt, 64, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (error, result) => (error ? reject(error) : resolve(result))))

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `${salt.toString('base64')}.${(await derive(password, salt)).toString('base64')}`
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split('.')
  const actual = await derive(password, Buffer.from(salt!, 'base64'))
  return timingSafeEqual(actual, Buffer.from(hash!, 'base64'))
}

// In memory: fine for one server, and a restart only resets the counters.
const hits = new Map<string, { count: number; resetAt: number }>()

/** Counts an attempt and says whether it is still within the limit. */
export function allow(bucket: string, max: number, windowMs: number): boolean {
  const now = Date.now()
  let entry = hits.get(bucket)
  if (!entry || entry.resetAt <= now) hits.set(bucket, (entry = { count: 0, resetAt: now + windowMs }))
  return ++entry.count <= max
}

export const forget = (bucket: string) => hits.delete(bucket)

setInterval(() => {
  for (const [bucket, entry] of hits) if (entry.resetAt <= Date.now()) hits.delete(bucket)
}, 60_000).unref()
