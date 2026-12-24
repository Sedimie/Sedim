import {
  createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scrypt,
  timingSafeEqual, type ScryptOptions,
} from 'node:crypto'
import { config } from './config'

const key = (purpose: string) => Buffer.from(hkdfSync('sha256', config.authSecret, '', purpose, 32))
const csrfKey = key('csrf')
const totpKey = key('totp-secret')
const backupKey = key('backup-code')

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url')
/** For high-entropy secrets only (session, invite and reset tokens). */
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
export const hashBackupCode = (userId: string, code: string) =>
  createHmac('sha256', backupKey).update(`${userId}:${code}`).digest('hex')

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

const sign = (nonce: string) => createHmac('sha256', csrfKey).update(nonce).digest('base64url')
export const newCsrfToken = () => {
  const nonce = randomToken(24)
  return `${nonce}.${sign(nonce)}`
}
export const isCsrfToken = (token: string) => {
  const [nonce, mac, ...rest] = token.split('.')
  return !!nonce && !!mac && rest.length === 0 && safeEqual(mac, sign(nonce))
}

// OWASP's scrypt parameters: N=2^17, r=8, p=1.
const SCRYPT: ScryptOptions = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }
const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 32, SCRYPT, (err, out) => (err ? reject(err) : resolve(out)))
  })

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `${salt.toString('base64')}:${(await derive(password, salt)).toString('base64')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt = '', hash = ''] = stored.split(':')
  const expected = Buffer.from(hash, 'base64')
  const actual = await derive(password, Buffer.from(salt, 'base64'))
  return expected.length === actual.length && timingSafeEqual(actual, expected)
}

export function encrypt(plain: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', totpKey, iv)
  const body = Buffer.concat([cipher.update(plain), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}

export function decrypt(sealed: string): Buffer {
  const data = Buffer.from(sealed, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', totpKey, data.subarray(0, 12), { authTagLength: 16 })
  decipher.setAuthTag(data.subarray(12, 28))
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()])
}
