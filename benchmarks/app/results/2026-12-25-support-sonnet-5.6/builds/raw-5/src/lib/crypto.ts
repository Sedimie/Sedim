import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
  type ScryptOptions,
} from 'node:crypto'
import { config } from '../config'

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url')

/** For high-entropy tokens, which need no salt or slow hash. */
export const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url')

/** A separate key for each purpose, all derived from AUTH_SECRET. */
const key = (purpose: string) => createHmac('sha256', config.authSecret).update(purpose).digest()

export const hmac = (purpose: string, value: string) =>
  createHmac('sha256', key(purpose)).update(value).digest('base64url')

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function encrypt(purpose: string, plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(purpose), iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url')
}

/** Null if the value was not made by `encrypt` with this secret and purpose. */
export function decrypt(purpose: string, sealed: string): string | null {
  try {
    const raw = Buffer.from(sealed, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', key(purpose), raw.subarray(0, 12), { authTagLength: 16 })
    decipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

const SCRYPT: ScryptOptions = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, 32, SCRYPT, (err, out) => (err ? reject(err) : resolve(out))),
  )

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `${salt.toString('base64url')}.${(await derive(password, salt)).toString('base64url')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split('.') as [string, string]
  const actual = await derive(password, Buffer.from(salt, 'base64url'))
  return timingSafeEqual(actual, Buffer.from(hash, 'base64url'))
}
