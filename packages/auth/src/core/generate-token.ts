import { createHash, randomInt } from 'node:crypto'

const LOWER_ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789'
const UPPER_ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const BACKUP_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

// randomInt is secure and gives every character the same chance
const randomString = (alphabet: string, length: number) =>
  Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join('')

const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * Generates a session token to send to the client (cookie value).
 * Never store this directly — store hashSessionToken(token) instead.
 * With a tag it only works as long as the account has the password of that tag.
 */
export function generateSessionToken(tag?: string): string {
  const token = randomString(LOWER_ALNUM, 40)
  return tag === undefined ? token : `${token}.${tag}`
}

/** Changes with every new password, also with the same one again. Made of the salt, which is random and no secret. */
export function passwordTag(passwordHash: string | null): string {
  return sha256Hex(passwordHash?.split('$')[4] ?? passwordHash ?? '').slice(0, 16)
}

/**
 * SHA-256 hashes a session token for DB storage.
 * On each request: hash the cookie value, look up the hash in sessions table.
 */
export function hashSessionToken(token: string): string {
  return sha256Hex(token)
}

/** Generates a token for magic links, email verification, and password reset. Single-use. */
export function generateOtpToken(): string {
  return randomString(LOWER_ALNUM, 64)
}

/** Generates a PKCE code verifier. Store server-side before redirecting to OAuth provider. */
export function generateCodeVerifier(): string {
  return randomString(UPPER_ALNUM, 64)
}

/**
 * Generates backup codes for MFA recovery. Format: XXXX-XXXX.
 * Hash each code before storing — use hashBackupCode(code).
 */
export function generateBackupCodes(count = 10): string[] {
  return Array.from({ length: count }, () => {
    const a = randomString(BACKUP_CHARS, 4)
    const b = randomString(BACKUP_CHARS, 4)
    return `${a}-${b}`
  })
}

/** Hashes a backup code for DB storage. Normalises to uppercase before hashing. */
export function hashBackupCode(code: string): string {
  return sha256Hex(code.toUpperCase())
}
