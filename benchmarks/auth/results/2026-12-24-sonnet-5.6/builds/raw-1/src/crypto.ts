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

/** Independent key per purpose, all derived from AUTH_SECRET. */
const key = (purpose: string) => createHmac('sha256', config.authSecret).update(purpose).digest()
const csrfKey = key('csrf')
const totpKey = key('totp-encryption')
const backupKey = key('backup-codes')

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url')
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
export const hashBackupCode = (userId: number, code: string) =>
  createHmac('sha256', backupKey).update(`${userId}:${code}`).digest('hex')
export const signCsrf = (nonce: string) => createHmac('sha256', csrfKey).update(nonce).digest('base64url')

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

// OWASP scrypt parameters: N=2^15, r=8, p=3.
const SCRYPT = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFC'), salt, 32, SCRYPT, (err, out) => (err ? reject(err) : resolve(out)))
  })
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const hash = await derive(password, salt)
  return `${salt.toString('base64url')}.${hash.toString('base64url')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split('.') as [string, string]
  const actual = await derive(password, Buffer.from(salt, 'base64url'))
  return timingSafeEqual(actual, Buffer.from(hash, 'base64url'))
}

export function encrypt(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', totpKey, iv)
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')
}

export function decrypt(sealed: string): string {
  const data = Buffer.from(sealed, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', totpKey, data.subarray(0, 12), { authTagLength: 16 })
  decipher.setAuthTag(data.subarray(12, 28))
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
}
