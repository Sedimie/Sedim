import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

// RFC 6238 TOTP / RFC 4226 HOTP
const TOTP_PERIOD = 30
const TOTP_DIGITS = 6
const TOTP_WINDOW = 1 // ±1 step to handle clock drift

// RFC 4648, the format authenticator apps expect
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** Generates a new TOTP secret. Store in DB, encode into QR code URI via buildTotpUri. */
export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(20))
}

/** Generates the current TOTP code for a secret. Useful for testing. */
export function generateTotpCode(secret: string, timestamp = Date.now()): string {
  const secretBytes = decodeBase32(secret)
  const counter = Math.floor(timestamp / 1000 / TOTP_PERIOD)
  return hotp(secretBytes, counter)
}

/**
 * Verifies a TOTP code. Checks ±1 window for clock drift.
 *
 * On success, store usedCounter and reject future codes where counter <= usedCounter.
 * This prevents replay attacks within the drift window.
 */
export function verifyTotpCode(
  secret: string,
  code: string,
  timestamp = Date.now(),
): { valid: boolean; usedCounter: number | null } {
  const secretBytes = decodeBase32(secret)
  const currentCounter = Math.floor(timestamp / 1000 / TOTP_PERIOD)

  for (let delta = -TOTP_WINDOW; delta <= TOTP_WINDOW; delta++) {
    const counter = currentCounter + delta
    if (isSameCode(code, hotp(secretBytes, counter))) {
      return { valid: true, usedCounter: counter }
    }
  }

  return { valid: false, usedCounter: null }
}

/**
 * Builds an otpauth:// URI for QR code generation.
 * Pass the result to a QR library (e.g. `qrcode`) to render the setup screen.
 */
export function buildTotpUri(secret: string, account: string, issuer: string): string {
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD),
  })
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?${params}`
}

export function encodeBase32(bytes: Uint8Array): string {
  const bits = Array.from(bytes, byte => byte.toString(2).padStart(8, '0')).join('')
  return (bits.match(/.{1,5}/g) ?? []).map(five => BASE32[parseInt(five.padEnd(5, '0'), 2)]).join('')
}

export function decodeBase32(text: string): Uint8Array {
  const values = Array.from(text.replace(/=+$/, ''), char => BASE32.indexOf(char))
  if (values.includes(-1)) throw new Error('Invalid base32 text')
  const bits = values.map(value => value.toString(2).padStart(5, '0')).join('')
  return Uint8Array.from(bits.match(/.{8}/g) ?? [], byte => parseInt(byte, 2))
}

function hotp(secret: Uint8Array, counter: number): string {
  const message = Buffer.alloc(8)
  message.writeBigUInt64BE(BigInt(counter))
  const digest = createHmac('sha1', secret).update(message).digest()

  const offset = digest[digest.length - 1]! & 0x0f
  const code =
    (((digest[offset]! & 0x7f) << 24) |
      ((digest[offset + 1]! & 0xff) << 16) |
      ((digest[offset + 2]! & 0xff) << 8) |
      (digest[offset + 3]! & 0xff)) %
    10 ** TOTP_DIGITS

  return code.toString().padStart(TOTP_DIGITS, '0')
}

function isSameCode(a: string, b: string): boolean {
  const [given, expected] = [Buffer.from(a), Buffer.from(b)]
  return given.length === expected.length && timingSafeEqual(given, expected)
}
