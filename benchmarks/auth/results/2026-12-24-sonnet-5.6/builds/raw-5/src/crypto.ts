import {
  createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync,
  randomBytes, scrypt, timingSafeEqual,
} from 'node:crypto'
import { config } from './config'

const derive = (purpose: string) =>
  Buffer.from(hkdfSync('sha256', config.authSecret, '', purpose, 32))
const csrfKey = derive('csrf')
const totpKey = derive('totp-secret')
const backupKey = derive('backup-code')

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url')
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
export const csrfTokenFor = (secret: string) =>
  createHmac('sha256', csrfKey).update(secret).digest('base64url')
export const hashBackupCode = (code: string) =>
  createHmac('sha256', backupKey).update(code).digest('hex')

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

// scrypt with an OWASP-recommended parameter set (32 MiB, p=3).
const SCRYPT = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }

const kdf = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, 32, SCRYPT, (err, key) => (err ? reject(err) : resolve(key))),
  )

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `${salt.toString('base64')}:${(await kdf(password, salt)).toString('base64')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':')
  const actual = await kdf(password, Buffer.from(salt!, 'base64'))
  return timingSafeEqual(actual, Buffer.from(hash!, 'base64'))
}

export function encryptSecret(plain: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', totpKey, iv)
  const data = Buffer.concat([cipher.update(plain), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}

export function decryptSecret(stored: string): Buffer {
  const raw = Buffer.from(stored, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', totpKey, raw.subarray(0, 12), { authTagLength: 16 })
  decipher.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()])
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32(data: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of data) {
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

function totpAt(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', secret).update(counter).digest()
  const offset = mac[mac.length - 1]! & 0x0f
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

/** Returns the matching time step (allowing one step of clock drift), or null. */
export function matchTotp(secret: Buffer, code: string): number | null {
  const now = Math.floor(Date.now() / 30_000)
  for (const step of [now, now - 1, now + 1]) {
    if (safeEqual(totpAt(secret, step), code)) return step
  }
  return null
}
