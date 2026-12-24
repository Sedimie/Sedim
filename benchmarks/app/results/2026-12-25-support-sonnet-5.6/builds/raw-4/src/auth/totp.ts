import { createHmac, randomBytes } from 'node:crypto'
import { safeEqual } from './crypto'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function newSecret(): string {
  let bits = 0, value = 0, out = ''
  for (const byte of randomBytes(20)) {
    value = ((value << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  return out
}

function decode(secret: string): Buffer {
  let bits = 0, value = 0
  const bytes: number[] = []
  for (const char of secret) {
    value = ((value << 5) | ALPHABET.indexOf(char)) & 0xffff
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(bytes)
}

function codeAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', decode(secret)).update(counter).digest()
  const offset = mac[mac.length - 1]! & 15
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

/** The time step the code belongs to (one step of clock drift allowed), or null. */
export function matchStep(secret: string, code: unknown, after = 0): number | null {
  if (typeof code !== 'string') return null
  const now = Math.floor(Date.now() / 30_000)
  for (const step of [now, now - 1, now + 1]) {
    if (step > after && safeEqual(codeAt(secret, step), code.replace(/\s/g, ''))) return step
  }
  return null
}
