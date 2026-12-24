// src/sedim/auth/index.ts
// ── Auth barrel ───────────────────────────────────────────────
// Import from here, not from individual files:
//   import { authRouter, sessionMiddleware, requireAuth } from './sedim/auth'

export { authConfig } from './config'
export { authRouter } from './router'
export { sessionMiddleware, requireAuth } from './middleware'
export type { User, OtpToken, OAuthAccount, TotpCredential, BackupCode } from './adapters/types'
export type { Session, SessionValidationResult } from './core/session'
export { hashPassword, verifyPassword, needsRehash } from './core/hash-password'
export { generateSessionToken, hashSessionToken } from './core/generate-token'
export { buildSession, validateSession } from './core/session'
