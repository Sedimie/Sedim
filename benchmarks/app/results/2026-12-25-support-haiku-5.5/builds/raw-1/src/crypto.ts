import { createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { config } from './config'

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

/** Keyed hash for storing tokens: a database leak alone does not reveal usable tokens. */
export function hmac(value: string): string {
  return createHmac('sha256', config.authSecret).update(value).digest('base64url')
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

function scryptAsync(password: string, salt: Buffer, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, keylen, (err, key) => (err ? reject(err) : resolve(key))),
  )
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await scryptAsync(password, salt, 64)
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, saltB64, keyB64] = stored.split('$')
  if (alg !== 'scrypt' || !saltB64 || !keyB64) return false
  const expected = Buffer.from(keyB64, 'base64')
  const actual = await scryptAsync(password, Buffer.from(saltB64, 'base64'), expected.length)
  return timingSafeEqual(actual, expected)
}

// ---- TOTP secrets at rest (AES-256-GCM, key derived from AUTH_SECRET) ----

function secretKey(): Buffer {
  return createHmac('sha256', config.authSecret).update('totp-secret-encryption').digest()
}

export function encryptSecret(plain: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', secretKey(), iv)
  const data = Buffer.concat([cipher.update(plain), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}

export function decryptSecret(encoded: string): Buffer {
  const buf = Buffer.from(encoded, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', secretKey(), buf.subarray(0, 12))
  decipher.setAuthTag(buf.subarray(12, 28))
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()])
}

// ---- TOTP (RFC 6238: SHA-1, 6 digits, 30 seconds) ----

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32Encode(buf: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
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
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of text.replace(/=+$/, '').toUpperCase()) {
    const idx = BASE32.indexOf(ch)
    if (idx < 0) throw new Error('Invalid base32')
    value = ((value << 5) | idx) & 0xffffff
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

function totpAt(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const h = createHmac('sha1', secret).update(counter).digest()
  const off = h[h.length - 1]! & 0x0f
  const bin =
    ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!
  return String(bin % 1_000_000).padStart(6, '0')
}

/**
 * Checks a code against the current 30-second step and one step either side.
 * Returns the matched step, or null. Steps at or before `lastStep` are refused so a code works once.
 */
export function verifyTotp(secret: Buffer, code: string, lastStep: number): number | null {
  if (!/^\d{6}$/.test(code)) return null
  const now = Math.floor(Date.now() / 30_000)
  for (const delta of [0, -1, 1]) {
    const step = now + delta
    if (step <= lastStep) continue
    if (safeEqual(totpAt(secret, step), code)) return step
  }
  return null
}
