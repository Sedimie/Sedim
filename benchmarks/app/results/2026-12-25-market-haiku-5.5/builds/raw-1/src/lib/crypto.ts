import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
} from 'node:crypto'
import { promisify } from 'node:util'

const scryptAsync = promisify(scryptCb) as unknown as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

// ---------- passwords (scrypt) ----------

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await scryptAsync(password, salt, 64)
  return `scrypt:${salt.toString('base64')}:${key.toString('base64')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltB64, keyB64] = stored.split(':')
  if (scheme !== 'scrypt' || !saltB64 || !keyB64) return false
  const expected = Buffer.from(keyB64, 'base64')
  const actual = await scryptAsync(password, Buffer.from(saltB64, 'base64'), expected.length)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

// ---------- secrets derived from AUTH_SECRET ----------

function authSecret(): string {
  const secret = process.env['AUTH_SECRET']
  if (!secret) throw new Error('AUTH_SECRET is not set')
  return secret
}

function subkey(purpose: string): Buffer {
  return createHash('sha256').update(`${purpose}:${authSecret()}`).digest()
}

/** AES-256-GCM. Output is iv.tag.ciphertext in base64url. */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', subkey('totp-secret'), iv)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64url')).join('.')
}

export function decryptSecret(stored: string): string {
  const [ivB64, tagB64, ctB64] = stored.split('.')
  if (!ivB64 || !tagB64 || !ctB64) throw new Error('malformed secret')
  const decipher = createDecipheriv('aes-256-gcm', subkey('totp-secret'), Buffer.from(ivB64, 'base64url'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'))
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]).toString('utf8')
}

export interface SetupPayload {
  uid: number
  secret: string // base32
  exp: number // epoch ms
}

/** Stateless, signed token returned by /auth/totp/setup and checked by /auth/totp/enable. */
export function signSetupToken(payload: SetupPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = createHmac('sha256', subkey('totp-setup')).update(body).digest('base64url')
  return `${body}.${sig}`
}

export function readSetupToken(token: string): SetupPayload | null {
  const [body, sig] = token.split('.')
  if (!body || !sig) return null
  const expected = createHmac('sha256', subkey('totp-setup')).update(body).digest('base64url')
  if (!safeEqual(sig, expected)) return null
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SetupPayload
    if (typeof payload.uid !== 'number' || typeof payload.secret !== 'string' || typeof payload.exp !== 'number') {
      return null
    }
    return payload
  } catch {
    return null
  }
}

// ---------- TOTP (RFC 6238: SHA-1, 6 digits, 30 seconds) ----------

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const STEP_MS = 30_000

export function base32Encode(buf: Buffer): string {
  let out = ''
  let bits = 0
  let value = 0
  for (const byte of buf) {
    value = ((value << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/=+$/, '').replace(/\s+/g, '').toUpperCase()
  const out: number[] = []
  let bits = 0
  let value = 0
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch)
    if (idx < 0) throw new Error('invalid base32')
    value = ((value << 5) | idx) & 0xffff
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20))
}

function hotp(key: Buffer, counter: number): string {
  const buf = Buffer.alloc(8)
  buf.writeBigUInt64BE(BigInt(counter))
  const h = createHmac('sha1', key).update(buf).digest()
  const offset = h[h.length - 1]! & 0x0f
  const code =
    ((h[offset]! & 0x7f) << 24) |
    (h[offset + 1]! << 16) |
    (h[offset + 2]! << 8) |
    h[offset + 3]!
  return String(code % 1_000_000).padStart(6, '0')
}

/**
 * Checks a 6-digit code against the secret, allowing one step either side.
 * Returns the matched time step, or null. Steps at or before `lastStep` are refused,
 * so a code can be used only once.
 */
export function matchTotp(secretBase32: string, code: string, lastStep: number | null): number | null {
  if (!/^\d{6}$/.test(code)) return null
  const key = base32Decode(secretBase32)
  const current = Math.floor(Date.now() / STEP_MS)
  for (const step of [current - 1, current, current + 1]) {
    if (lastStep !== null && step <= lastStep) continue
    if (safeEqual(hotp(key, step), code)) return step
  }
  return null
}

// ---------- backup codes ----------

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // 32 symbols, so byte % 32 is unbiased

export function generateBackupCodes(count: number): { display: string[]; hashes: string[] } {
  const display: string[] = []
  const hashes: string[] = []
  for (let i = 0; i < count; i++) {
    let raw = ''
    for (const byte of randomBytes(10)) raw += CODE_ALPHABET[byte % 32]
    display.push(`${raw.slice(0, 5)}-${raw.slice(5)}`)
    hashes.push(hashBackupCode(raw))
  }
  return { display, hashes }
}

/** Accepts the code with or without the dash, in any letter case. */
export function hashBackupCode(input: string): string {
  return sha256(input.replace(/[^A-Za-z0-9]/g, '').toUpperCase())
}
