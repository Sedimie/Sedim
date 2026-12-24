import { createHmac, randomBytes } from 'node:crypto'
import { safeEqual } from './security'

// RFC 6238 TOTP: HMAC-SHA1, 6 digits, 30-second steps.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32Encode(buf: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of buf) {
    value = ((value << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(input: string): Buffer {
  const clean = input.replace(/[\s=]/g, '').toUpperCase()
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch)
    if (idx < 0) throw new Error('invalid base32')
    value = ((value << 5) | idx) & 0xffff
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export function generateSecret(): string {
  return base32Encode(randomBytes(20))
}

function hotp(key: Buffer, counter: number): string {
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(counter))
  const h = createHmac('sha1', key).update(msg).digest()
  const off = h[h.length - 1]! & 0x0f
  const code =
    (((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!) % 1_000_000
  return String(code).padStart(6, '0')
}

/** Normalizes user input: spaces removed. Returns null unless it is 6 digits. */
export function normalizeTotpCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const code = raw.replace(/\s/g, '')
  return /^\d{6}$/.test(code) ? code : null
}

/**
 * Checks a code against the secret, allowing one step of clock drift either way.
 * Returns the matched time step, or null. Steps at or before `lastStep` are rejected
 * so a code can be used only once.
 */
export function verifyTotp(secretBase32: string, code: string, lastStep: number): number | null {
  const key = base32Decode(secretBase32)
  const now = Math.floor(Date.now() / 1000 / 30)
  for (let step = now - 1; step <= now + 1; step++) {
    if (step <= lastStep) continue
    if (safeEqual(hotp(key, step), code)) return step
  }
  return null
}
