import type { AppDatabaseAdapter } from '../types'

export interface AuthConfig {
  db: AppDatabaseAdapter
  /** AUTH_SECRET env var. Min 32 chars. */
  secret: string
  /** Public address of the app, used in emailed links. */
  appUrl: string
  /** The only user who may create invites. Lowercase. */
  adminEmail: string
  /** Email domains that may not sign up. Lowercase ASCII. */
  blockedDomains: Set<string>
  cookieName?: string
  /** Defaults to true in production (process.env.NODE_ENV === 'production'). */
  secureCookies?: boolean
}

export type ResolvedAuthConfig = Required<AuthConfig>

export function resolveConfig(config: AuthConfig): ResolvedAuthConfig {
  return {
    ...config,
    cookieName: config.cookieName ?? 'auth_session',
    secureCookies: config.secureCookies ?? process.env['NODE_ENV'] === 'production',
  }
}
