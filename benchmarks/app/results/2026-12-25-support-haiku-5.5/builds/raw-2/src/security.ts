import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto'
import { config } from './config'

/** Length in characters (code points), so emoji count as one. */
export function charLength(s: string): number {
  return [...s].length
}

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const email = raw.trim().toLowerCase()
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null
  return email
}

export function isTeamEmail(email: string): boolean {
  return email.split('@').pop() === config.teamDomain
}

export function isValidPassword(raw: unknown): raw is string {
  return typeof raw === 'string' && charLength(raw) >= 8 && charLength(raw) <= 200
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

/** Keyed HMAC-SHA256, base64url. `purpose` keeps different uses from colliding. */
export function mac(purpose: string, data: string): string {
  return createHmac('sha256', config.authSecret).update(`${purpose}:${data}`).digest('base64url')
}

// ---- Passwords (scrypt) ----

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key))),
  )
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await scryptAsync(password, salt)
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltB64, keyB64] = stored.split('$')
  if (scheme !== 'scrypt' || !saltB64 || !keyB64) return false
  const expected = Buffer.from(keyB64, 'base64')
  const actual = await scryptAsync(password, Buffer.from(saltB64, 'base64'))
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** Burns the same CPU time as a real check, so unknown emails are not faster to reject. */
export async function burnPasswordTime(password: string): Promise<void> {
  await scryptAsync(password, Buffer.alloc(16))
}

// ---- Sealing (AES-256-GCM) for secrets stored in the database ----

const sealKey = createHash('sha256').update(config.authSecret).update('seal').digest()

export function seal(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', sealKey, iv)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64')).join('.')
}

export function unseal(sealed: string): string {
  const [iv, tag, ct] = sealed.split('.').map((p) => Buffer.from(p, 'base64'))
  if (!iv || !tag || !ct) throw new Error('malformed sealed value')
  const decipher = createDecipheriv('aes-256-gcm', sealKey, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
}

// ---- Signed, expiring tokens (stateless) ----

export function signToken(payload: object): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${mac('token', body)}`
}

export function openToken<T>(token: unknown): T | null {
  if (typeof token !== 'string') return null
  const [body, sig] = token.split('.')
  if (!body || !sig || !safeEqual(sig, mac('token', body))) return null
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T
  } catch {
    return null
  }
}

// ---- Payment card redaction ----

/** 13 to 19 digits, optionally with one space or dash between digits. */
const CARD_PATTERN = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g

export function redactCards(text: string): string {
  return text.replace(CARD_PATTERN, '[card removed]')
}
