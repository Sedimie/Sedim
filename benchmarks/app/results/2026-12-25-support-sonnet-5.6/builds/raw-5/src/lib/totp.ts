import { createHmac, randomBytes } from 'node:crypto'
import { safeEqual } from './crypto'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function newTotpSecret(): string {
  let bits = ''
  for (const byte of randomBytes(20)) bits += byte.toString(2).padStart(8, '0')
  return bits.match(/.{5}/g)!.map((chunk) => ALPHABET[parseInt(chunk, 2)]).join('')
}

function decodeBase32(secret: string): Buffer {
  let bits = ''
  for (const char of secret) bits += ALPHABET.indexOf(char).toString(2).padStart(5, '0')
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((chunk) => parseInt(chunk, 2)))
}

function codeAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', decodeBase32(secret)).update(counter).digest()
  const offset = digest[digest.length - 1]! & 0x0f
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

/** The time step the code belongs to (one step of clock drift either way), or null. */
export function matchTotp(secret: string, code: string, afterStep = 0): number | null {
  const now = Math.floor(Date.now() / 30_000)
  for (const step of [now - 1, now, now + 1]) {
    if (step > afterStep && safeEqual(codeAt(secret, step), code)) return step
  }
  return null
}
