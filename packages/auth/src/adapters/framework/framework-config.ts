import type { DatabaseAdapter, User } from '../types.js'
import type { EmailTransportConfig } from '../../core/email-transport.js'
import { setRateLimitStore } from '../../core/rate-limit.js'
import type { RateLimitStore } from '../../core/rate-limit-store.js'

// ── OAuth provider config ─────────────────────────────────────

export interface OAuthProviderConfig {
  providerId: string
  clientId: string
  clientSecret: string
  authorizationUrl: string
  tokenUrl: string
  userinfoUrl: string
  /** Lists the user's emails, for providers that leave them out of the profile (GitHub). */
  emailsUrl?: string
  scopes: string[]
  /** Maps the provider's userinfo response to a normalized profile. */
  mapProfile: (profile: Record<string, unknown>) => OAuthProfile
  /**
   * OIDC discovery URL (e.g. 'https://accounts.google.com/.well-known/openid-configuration').
   * If provided, the module will validate id_token and use OIDC claims.
   * Implies openid scope if not already present.
   */
  discoveryUrl?: string
  /**
   * For OIDC: the OAuth 2.0 client ID must match the id_token `aud`/`azp` claim.
   * Auto-populated from clientId if not set.
   */
  oidcClientId?: string
}

export interface OAuthProfile {
  providerUserId: string
  email: string
  emailVerified: boolean
}

// ── Built-in provider presets ─────────────────────────────────
// Users pass clientId + clientSecret — everything else is pre-configured.

export interface GoogleOIDCOptions {
  /** Enable OIDC by providing the discovery URL. */
  discoveryUrl: 'https://accounts.google.com/.well-known/openid-configuration'
  /** Optional — defaults to clientId. */
  oidcClientId?: string
}

// #if oauth-google
export function googleProvider(
  clientId: string,
  clientSecret: string,
  options?: GoogleOIDCOptions,
): OAuthProviderConfig {
  return {
    providerId: 'google',
    clientId,
    clientSecret,
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userinfoUrl: 'https://www.googleapis.com/oauth2/v3/userinfo',
    scopes: ['openid', 'email', 'profile'],
    ...(options?.discoveryUrl ? { discoveryUrl: options.discoveryUrl, oidcClientId: options.oidcClientId ?? clientId } : {}),
    mapProfile(profile) {
      return {
        providerUserId: String(profile['sub']),
        email: String(profile['email']),
        emailVerified: Boolean(profile['email_verified']),
      }
    },
  }
}
// #endif

// #if oauth-github
export function githubProvider(clientId: string, clientSecret: string): OAuthProviderConfig {
  return {
    providerId: 'github',
    clientId,
    clientSecret,
    authorizationUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    userinfoUrl: 'https://api.github.com/user',
    emailsUrl: 'https://api.github.com/user/emails',
    scopes: ['read:user', 'user:email'],
    mapProfile(profile) {
      return {
        providerUserId: String(profile['id']),
        email: '', // private for many users, so it comes from emailsUrl
        emailVerified: false,
      }
    },
  }
}
// #endif

// #if oauth-discord
export function discordProvider(clientId: string, clientSecret: string): OAuthProviderConfig {
  return {
    providerId: 'discord',
    clientId,
    clientSecret,
    authorizationUrl: 'https://discord.com/api/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    userinfoUrl: 'https://discord.com/api/users/@me',
    scopes: ['identify', 'email'],
    mapProfile(profile) {
      return {
        providerUserId: String(profile['id']),
        email: String(profile['email']),
        emailVerified: Boolean(profile['verified']),
      }
    },
  }
}
// #endif

// ── Rules of your product ──────────────────────────────────────

export interface Refusal {
  /** HTTP status, such as 403. */
  status: number
  error: string
}

export interface SignupRequest {
  /** Trimmed and in lower case. */
  email: string
  method: 'password' | 'magic-link' | 'oauth'
  /** Everything the client sent to POST /signup, unchecked. Empty for the other methods. */
  input: Record<string, unknown>
}

/** Every rule is optional. */
export interface AuthRules {
  /** Sends every email of auth your way, instead of with the SMTP_* settings. A failure is logged. */
  sendEmail?(mail: { to: string; subject: string; text: string; html: string }): Promise<void> | void
  /** Default 8. */
  minPasswordLength?: number
  /** Runs right before a new account is stored, for every way to sign up. Return a refusal to stop it. */
  beforeSignup?(signup: SignupRequest): Promise<Refusal | void> | Refusal | void
  /** Runs once for each new account, before the answer is sent. */
  afterSignup?(user: User, signup: SignupRequest): Promise<void> | void
  /**
   * True: people confirm their email address before they turn on 2FA. Default false: until the address is
   * confirmed, whoever controls that mailbox can remove the 2FA, with a password reset for example.
   */
  confirmEmailBefore2fa?: boolean
  /**
   * May this person use another email address? Return a refusal to stop it. With a `beforeSignup` rule and
   * without this one, addresses cannot be changed, so nobody gets around your signup rule.
   */
  beforeEmailChange?(user: User, email: string): Promise<Refusal | void> | Refusal | void
  /** Runs before an account is deleted. Delete your own data of this person here. It can run again if a later step fails. */
  beforeDelete?(user: User): Promise<void> | void
}

// ── Auth config ───────────────────────────────────────────────

export interface AuthConfig {
  db: DatabaseAdapter
  /** AUTH_SECRET env var — used to sign state params. Min 32 chars. */
  secret: string
  rules?: AuthRules
  providers?: OAuthProviderConfig[]
  cookieName?: string
  /** Defaults to true in production (process.env.NODE_ENV === 'production'). */
  secureCookies?: boolean
  /** Base path for auth routes. Defaults to '/auth'. */
  basePath?: string
  /**
   * Rate limiter store. Defaults to in-memory Map (single-process).
   * Pass `new RedisRateLimitStore(redisClient)` for multi-instance prod.
   */
  rateLimiter?: { store?: RateLimitStore }
  /**
   * Email transport configuration. Defaults to nodemailer with env var SMTP_*.
   *   { transport: 'resend', resend: { apiKey: 're_xxx' } }
   *   { transport: 'postmark', postmark: { apiKey: 'xxx' } }
   *   { transport: 'ses', ses: { region: 'us-east-1', from: 'noreply@domain.com' } }
   *   { transport: 'nodemailer', smtp: { host, port, user, pass, from } }
   *   { transport: 'custom', send: ({ to, subject, html, text }) => myMailer(...) }
   */
  email?: EmailTransportConfig
  /** From links.ts. Emails go through it, and it sends them with the settings above. */
  queueEmail?: NonNullable<EmailTransportConfig['queue']>
  /** From links.ts. Runs before your `beforeDelete` rule. If it throws, nothing is deleted. */
  checkDelete?: (userId: string) => Promise<void>
  /** From links.ts. Runs before an account is deleted, and once more after it. If the first one throws, the account stays. */
  onDelete?: (userId: string) => Promise<void>
}

export interface ResolvedAuthConfig {
  db: DatabaseAdapter
  secret: string
  rules?: AuthRules
  providers: OAuthProviderConfig[]
  cookieName: string
  secureCookies: boolean
  /** Full URL of the auth routes, such as https://yourdomain.com/api/auth */
  basePath: string
  /** APP_URL env var, without a trailing slash */
  appUrl: string
  checkDelete?: (userId: string) => Promise<void>
  onDelete?: (userId: string) => Promise<void>
  providerMap: Map<string, OAuthProviderConfig>
  email: EmailTransportConfig
}

function rulesEmail(rules: AuthRules | undefined): EmailTransportConfig | undefined {
  if (!rules?.sendEmail) return undefined
  return { transport: 'custom', send: async mail => rules.sendEmail?.({ to: mail.to, subject: mail.subject, text: mail.text ?? '', html: mail.html }) }
}

export function resolveConfig(config: AuthConfig): ResolvedAuthConfig {
  const email = rulesEmail(config.rules) ?? config.email ?? { transport: 'nodemailer' as const, smtp: { host: process.env.SMTP_HOST!, port: parseInt(process.env.SMTP_PORT ?? '587'), user: process.env.SMTP_USER!, pass: process.env.SMTP_PASS!, from: process.env.SMTP_FROM ?? 'Sedim <noreply@sedim.dev>' } }
  const providers = config.providers ?? []
  // providers and emails need full URLs
  const appUrl = (process.env['APP_URL'] || 'http://localhost:3000').replace(/\/$/, '')
  if (config.rateLimiter?.store) setRateLimitStore(config.rateLimiter.store)
  return {
    ...config,
    providers,
    providerMap: new Map(providers.map(p => [p.providerId, p])),
    cookieName: config.cookieName ?? 'auth_session',
    secureCookies: config.secureCookies ?? process.env['NODE_ENV'] === 'production',
    basePath: new URL(config.basePath ?? '/auth', appUrl).href.replace(/\/$/, ''),
    appUrl,
    email: { ...email, ...(config.queueEmail && { queue: config.queueEmail }) },
  }
}
