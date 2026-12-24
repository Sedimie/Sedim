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

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url')
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/** Signs a value with AUTH_SECRET: returns `value.signature`. */
export function sign(value: string): string {
  const mac = createHmac('sha256', config.authSecret).update(value).digest('base64url')
  return `${value}.${mac}`
}

/** Returns the value if the signature is valid, otherwise null. */
export function unsign(signed: string): string | null {
  const i = signed.lastIndexOf('.')
  if (i <= 0) return null
  const value = signed.slice(0, i)
  return safeEqual(signed, sign(value)) ? value : null
}

// ---- Passwords (scrypt) ----

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key))),
  )
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await derive(password, salt)
  return `${salt.toString('base64')}:${key.toString('base64')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [saltB64, keyB64] = stored.split(':')
  if (!saltB64 || !keyB64) return false
  const expected = Buffer.from(keyB64, 'base64')
  const actual = await derive(password, Buffer.from(saltB64, 'base64'))
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

// ---- Encryption of TOTP secrets at rest (AES-256-GCM) ----

function encryptionKey(): Buffer {
  return createHash('sha256').update(`totp-secret:${config.authSecret}`).digest()
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv)
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), ciphertext].map((b) => b.toString('base64')).join('.')
}

export function decryptSecret(encrypted: string): string {
  const [iv, tag, ciphertext] = encrypted.split('.').map((p) => Buffer.from(p, 'base64'))
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv!)
  decipher.setAuthTag(tag!)
  return Buffer.concat([decipher.update(ciphertext!), decipher.final()]).toString('utf8')
}

// ---- TOTP (RFC 6238: SHA-1, 6 digits, 30 seconds) ----

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32Encode(buf: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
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
  for (const c of text.toUpperCase().replace(/=+$/, '')) {
    const idx = BASE32.indexOf(c)
    if (idx < 0) throw new Error('Invalid base32')
    value = (value << 5) | idx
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

export function totpAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const hmac = createHmac('sha1', base32Decode(secret)).update(counter).digest()
  const offset = hmac[hmac.length - 1] & 0x0f
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    (hmac[offset + 1] << 16) |
    (hmac[offset + 2] << 8) |
    hmac[offset + 3]
  return String(binary % 1_000_000).padStart(6, '0')
}

/**
 * Checks a code against the current step and one step either side.
 * Returns the matched time step, or null. Steps at or before `lastStep` are
 * rejected so a code cannot be used twice.
 */
export function verifyTotp(secret: string, code: string, lastStep: number): number | null {
  const current = Math.floor(Date.now() / 30_000)
  for (const step of [current - 1, current, current + 1]) {
    if (step > lastStep && safeEqual(totpAt(secret, step), code)) return step
  }
  return null
}

// ---- Backup codes ----

/** A display code such as `ab3de-fg7hk`. */
export function generateBackupCode(): string {
  const s = base32Encode(randomBytes(8)).slice(0, 10)
  return `${s.slice(0, 5)}-${s.slice(5)}`
}

/** Normalises user input so that dashes, spaces and case do not matter. */
export function normalizeBackupCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z2-7]/g, '')
}
