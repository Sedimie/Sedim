import type { DatabaseAdapter } from '../types'

export interface AuthConfig {
  db: DatabaseAdapter
  /** AUTH_SECRET env var. Signs and encrypts. Min 32 chars. */
  secret: string
  /** The user with this email is the admin. */
  adminEmail: string
  /** An invite code that exists from the start. */
  bootstrapInvite?: string
  /** Email domains that cannot sign up. Their subdomains cannot either. */
  blockedDomains?: string[]
  /** Public URL of the app, used in emailed links. Never taken from request headers. */
  appUrl: string
  cookieName?: string
  /** Defaults to true in production (NODE_ENV === 'production'). */
  secureCookies?: boolean
}

export type ResolvedAuthConfig = Required<Omit<AuthConfig, 'bootstrapInvite'>> & { bootstrapInvite?: string }

export function resolveConfig(config: AuthConfig): ResolvedAuthConfig {
  return {
    ...config,
    adminEmail: config.adminEmail.trim().toLowerCase(),
    blockedDomains: config.blockedDomains ?? [],
    appUrl: config.appUrl.replace(/\/+$/, ''),
    cookieName: config.cookieName ?? 'auth_session',
    secureCookies: config.secureCookies ?? process.env['NODE_ENV'] === 'production',
  }
}
