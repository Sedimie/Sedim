// src/sedim/auth/index.ts
// ── Auth barrel ───────────────────────────────────────────────
// Re-exports everything you need to use auth in your app.
// Import from here, not from individual files.

export { authConfig } from './config'
export { authRouter, invitesRouter } from './router'
export { csrfGuard } from './adapters/framework/express'
export { ensureBootstrapInvite } from './adapters/framework/operations'
export { sessionMiddleware, requireAuth } from './middleware'
export type { User, OtpToken, OAuthAccount, TotpCredential, BackupCode } from './adapters/types'
export type { Session, SessionValidationResult } from './core/session'
export { hashPassword, verifyPassword, needsRehash } from './core/hash-password'
export { generateSessionToken, hashSessionToken } from './core/generate-token'
export { buildSession, validateSession } from './core/session'
