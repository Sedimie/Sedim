import { createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { config } from './config'

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url')

/** Keyed hash; the purpose keeps values for one use from working for another. */
export const mac = (purpose: string, value: string) =>
  createHmac('sha256', config.authSecret).update(`${purpose}\0${value}`).digest('base64url')

export function equal(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

const key = () => createHmac('sha256', config.authSecret).update('encryption').digest()

export function encrypt(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(), iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url')
}

export function decrypt(sealed: string): string | null {
  try {
    const raw = Buffer.from(sealed, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12), { authTagLength: 16 })
    decipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) => {
    const options = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
    scrypt(password.normalize('NFKC'), salt, 32, options, (err, out) => (err ? reject(err) : resolve(out)))
  })

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `${salt.toString('base64url')}.${(await derive(password, salt)).toString('base64url')}`
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [salt = '', hash = ''] = stored.split('.')
  return equal((await derive(password, Buffer.from(salt, 'base64url'))).toString('base64url'), hash)
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function newTotpSecret(): string {
  // 32 base32 characters = 160 bits
  return [...randomBytes(32)].map((b) => BASE32[b & 31]).join('')
}

function totpAt(secret: string, step: number): string {
  let bits = ''
  for (const c of secret) bits += BASE32.indexOf(c).toString(2).padStart(5, '0')
  const bytes = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', bytes).update(counter).digest()
  const offset = digest[digest.length - 1]! & 15
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

/** The time step the code belongs to (one step of clock drift allowed), or null. */
export function totpStep(secret: string, code: unknown): number | null {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null
  const now = Math.floor(Date.now() / 30_000)
  return [now, now - 1, now + 1].find((step) => equal(totpAt(secret, step), code)) ?? null
}
