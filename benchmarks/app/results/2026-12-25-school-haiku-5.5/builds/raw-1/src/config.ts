function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

const blockedWords = (process.env['BLOCKED_WORDS'] ?? '')
  .split(',')
  .map((w) => w.trim())
  .filter((w) => w.length > 0)

export const config = {
  port: Number(process.env['PORT'] ?? 3000),
  authSecret: required('AUTH_SECRET'),
  teacherCode: required('TEACHER_CODE'),
  blockedWords,
  /** Base URL used in links that are sent by email. */
  appUrl: process.env['APP_URL'] ?? `http://localhost:${process.env['PORT'] ?? 3000}`,
  secureCookies: process.env['NODE_ENV'] === 'production',
}

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000
export const PENDING_LOGIN_MAX_ATTEMPTS = 5
export const TOTP_SETUP_TTL_MS = 15 * 60 * 1000
export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000
