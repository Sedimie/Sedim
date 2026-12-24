// src/sedim/auth/ui/auth-client.ts
// ── Auth API client ───────────────────────────────────────────
// Typed fetch wrappers for all auth endpoints.
// Components import from here — not raw fetch.
// If you change basePath in config.ts, update BASE_PATH here too.

// If you change basePath in config.ts, update BASE_PATH here too.
// API_BASE_PATH is substituted at stamp time: /api/auth for Next.js, /auth for the others.
// If the API is on another origin, it must allow this one with CORS and credentials.
const BASE_PATH = (() => {
  if (typeof process !== 'undefined' && process.env?.['NEXT_PUBLIC_API_URL']) {
    return `${process.env['NEXT_PUBLIC_API_URL']}/api/auth`
  }
  if (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_API_URL) {
    return `${(import.meta as any).env.VITE_API_URL}{{API_BASE_PATH}}`
  }
  return '{{API_BASE_PATH}}'
})()

export interface AuthUser {
  id: string
  email: string
  emailVerified: boolean
  createdAt: string
}

export interface AuthSession {
  user: AuthUser | null
}

export interface SessionInfo {
  id: string
  expiresAt: string
  fresh: boolean
  createdAt: string
}

export type AuthError =
  | 'invalid-credentials'
  | 'email-taken'
  | 'user-not-found'
  | 'token-expired'
  | 'token-invalid'
  | 'totp-invalid'
  | 'totp-not-enabled'
  | 'totp-already-enabled'
  | 'email-unverified'
  | 'backup-code-invalid'
  | 'oauth-provider-unknown'
  | 'oauth-email-unverified'
  | 'account-locked'
  | 'rate-limited'
  | 'network-error'
  | string

export type AuthResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: AuthError }

// ── CSRF token ──────────────────────────────────────────────────

let _csrfToken: string | null = null

/**
 * Fetches and caches the CSRF token from the server.
 * Optional: every POST below loads a token by itself when it needs one.
 */
export async function loadCsrfToken(): Promise<string | null> {
  const result = await get<{ token: string }>('/csrf-token')
  if (result.ok) {
    _csrfToken = result.data.token
    return _csrfToken
  }
  return null
}

function csrfHeader(): Record<string, string> {
  return _csrfToken ? { 'x-csrf-token': _csrfToken } : {}
}

// ── Internal fetch helpers ───────────────────────────────────────

async function post<T>(path: string, body: unknown): Promise<AuthResult<T>> {
  if (!_csrfToken) await loadCsrfToken()
  const result = await send<T>(path, body)
  if (result.ok || result.error !== 'csrf-invalid') return result
  // The token expired, or another tab replaced it: get a new one and try once more.
  await loadCsrfToken()
  return send(path, body)
}

async function send<T>(path: string, body: unknown): Promise<AuthResult<T>> {
  try {
    const res = await fetch(`${BASE_PATH}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...csrfHeader() },
      body: JSON.stringify(body),
      credentials: 'include',
    })
    const json = await res.json() as Record<string, unknown>
    if (!res.ok) return { ok: false, error: (json['error'] as AuthError) ?? 'network-error' }
    return { ok: true, data: json as T }
  } catch {
    return { ok: false, error: 'network-error' }
  }
}

async function get<T>(path: string): Promise<AuthResult<T>> {
  try {
    const res = await fetch(`${BASE_PATH}${path}`, { credentials: 'include' })
    const json = await res.json() as Record<string, unknown>
    if (!res.ok) return { ok: false, error: (json['error'] as AuthError) ?? 'network-error' }
    return { ok: true, data: json as T }
  } catch {
    return { ok: false, error: 'network-error' }
  }
}

// ── Session ───────────────────────────────────────────────────

export async function getSession(): Promise<AuthUser | null> {
  const result = await get<{ user: AuthUser | null }>('/session')
  return result.ok ? result.data.user : null
}

export async function listSessions(): Promise<AuthResult<SessionInfo[]>> {
  const result = await get<{ sessions: SessionInfo[] }>('/sessions')
  return result.ok ? { ok: true, data: result.data.sessions } : result
}

export async function revokeSession(sessionId: string): Promise<AuthResult<{ ok: true }>> {
  return post('/sessions/revoke', { sessionId })
}

export async function revokeAllSessions(): Promise<AuthResult<{ ok: true }>> {
  return post('/sessions/revoke-all', {})
}

// #if email-password
// ── Email + Password ──────────────────────────────────────────

export async function login(
  email: string,
  password: string,
): Promise<AuthResult<{ user: AuthUser } | { requiresTotp: true }>> {
  return post('/login', { email, password })
}

export async function signup(
  email: string,
  password: string,
): Promise<AuthResult<{ user: AuthUser }>> {
  return post('/signup', { email, password })
}
// #endif

export async function logout(): Promise<void> {
  await post('/logout', {})
}

// #if magic-link
// ── Magic link ────────────────────────────────────────────────

export async function requestMagicLink(email: string): Promise<AuthResult<{ ok: true }>> {
  return post('/magic-link', { email })
}
// #endif

// #if email-password
// ── Password reset ────────────────────────────────────────────

export async function requestPasswordReset(email: string): Promise<AuthResult<{ ok: true }>> {
  return post('/password-reset/request', { email })
}

export async function confirmPasswordReset(
  token: string,
  password: string,
): Promise<AuthResult<{ ok: true }>> {
  return post('/password-reset/confirm', { token, password })
}
// #endif

// #if totp
// ── TOTP ──────────────────────────────────────────────────────

export async function verifyTotp(code: string): Promise<AuthResult<{ user: AuthUser }>> {
  return post('/totp/verify', { code })
}

export async function verifyBackupCode(code: string): Promise<AuthResult<{ user: AuthUser }>> {
  return post('/totp/backup', { code })
}

/** Starts turning on 2FA. Show `uri` as a QR code, then call enableTotp with the first code. */
export async function setupTotp(): Promise<AuthResult<{ setupToken: string; secret: string; uri: string }>> {
  return post('/totp/setup', {})
}

/** Turns 2FA on. Show the backup codes: they cannot be read again. */
export async function enableTotp(setupToken: string, code: string): Promise<AuthResult<{ backupCodes: string[] }>> {
  return post('/totp/enable', { setupToken, code })
}

/** Turns 2FA off. Takes an authenticator code or a backup code. */
export async function disableTotp(code: string): Promise<AuthResult<{ ok: true }>> {
  return post('/totp/disable', { code })
}

/** Emails a link that confirms the signed-in user's address. 2FA needs a confirmed address. */
export async function requestEmailVerification(): Promise<AuthResult<{ ok: true }>> {
  return post('/verify-email/request', {})
}
// #endif

// ── OAuth ─────────────────────────────────────────────────────
// Redirects the browser — no fetch needed.

// #if oauth-*
export function redirectToOAuth(provider: 'google' | 'github' | 'discord' | string): void {
  window.location.href = `${BASE_PATH}/oauth/${provider}`
}
// #endif

// #if jwt
// ── JWT refresh ────────────────────────────────────────────────

/**
 * Refreshes an expired or expiring access token using the httpOnly refresh_token cookie.
 * The browser never sees the refresh token — it lives in an httpOnly cookie.
 */
export async function refreshAccessToken(): Promise<AuthResult<{ ok: true }>> {
  return post('/refresh', {})
}

/**
 * Revokes the refresh token (used on logout for full token cleanup).
 */
export async function revokeRefreshToken(): Promise<AuthResult<{ ok: true }>> {
  return post('/refresh/revoke', {})
}
// #endif

// ── Server Components (Next.js App Router) ─────────────────────

/**
 * Gets the current session in Server Components and Route Handlers.
 * Reads the session cookie directly — no HTTP round-trip.
 *
 * Usage:
 *   import { getServerSession } from './auth-client'
 *   const user = await getServerSession()
 */
export async function getServerSession(): Promise<AuthUser | null> {
  const result = await get<{ user: AuthUser | null }>('/session')
  return result.ok ? result.data.user : null
}
