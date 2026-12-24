// src/sedim/auth/index.ts
// ── Auth barrel ───────────────────────────────────────────────
// Re-exports everything you need to use auth in your app.
// Import from here, not from individual files.
//
// Server-side (Server Components, Route Handlers, Server Actions):
//   import { getSession, authConfig } from '@/sedim/auth'
//   import type { User, Session } from '@/sedim/auth'
//
// Client-side (Client Components):
//   import { useAuth } from '@/sedim/auth'
//   import { LoginForm, SignupForm } from '@/sedim/auth'

// ── Server exports ────────────────────────────────────────────
export { authConfig } from './config'
export { authRouter } from './router'
export { sessionMiddleware, requireAuth } from './middleware'
export { csrfGuard } from './adapters/framework/express'
export type { User, OtpToken, OAuthAccount, TotpCredential, BackupCode } from './adapters/types'
export type { Session, SessionValidationResult } from './core/session'
export { hashPassword, verifyPassword, needsRehash } from './core/hash-password'
export { generateSessionToken, hashSessionToken } from './core/generate-token'
export { buildSession, validateSession } from './core/session'


