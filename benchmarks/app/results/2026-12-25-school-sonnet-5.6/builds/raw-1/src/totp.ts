import { createHmac, randomBytes } from 'node:crypto'
import { safeEqual } from './crypto'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const PERIOD = 30

export function newSecret(): string {
  let bits = ''
  for (const byte of randomBytes(20)) bits += byte.toString(2).padStart(8, '0')
  return bits.match(/.{5}/g)!.map(chunk => ALPHABET[parseInt(chunk, 2)]).join('')
}

function decodeBase32(secret: string): Buffer {
  let bits = ''
  for (const char of secret) bits += ALPHABET.indexOf(char).toString(2).padStart(5, '0')
  return Buffer.from(bits.match(/.{8}/g)!.map(chunk => parseInt(chunk, 2)))
}

function codeAt(key: Buffer, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', key).update(counter).digest()
  const offset = digest[digest.length - 1]! & 0xf
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

/** The time step the code belongs to (one step of clock drift allowed), if it is newer than `after`. */
export function matchStep(secret: string, code: string, after: number): number | null {
  const key = decodeBase32(secret)
  const now = Math.floor(Date.now() / 1000 / PERIOD)
  for (const step of [now - 1, now, now + 1]) {
    if (step > after && safeEqual(codeAt(key, step), code)) return step
  }
  return null
}
