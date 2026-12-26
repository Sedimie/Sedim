// src/sedim/auth/adapters/framework/account.ts
// What signed-in people do with their own account, the same for every framework.

import { generateOtpToken, hashSessionToken } from '../../core/generate-token.js'
// #if jwt
import { createAccessToken } from '../../core/jwt.js'
// #endif
import { buildEmailChangeEmail, buildNoticeEmail, sendEmail } from '../../core/email-transport.js'
import { confirmLimiter, emailLimiter } from '../../core/rate-limit.js'
// #if email-password
import { hashPassword, verifyPassword } from '../../core/hash-password.js'
import { replacePassword, startSession } from './operations.js'
// #endif
import type { Session } from '../../core/session.js'
import type { User } from '../types.js'
import type { ResolvedAuthConfig } from './framework-config.js'
import { isEmail, isPasswordLength, isText, normalizeEmail, validateRequest } from './operations.js'
// #if passkeys
import { handlePasskeys, loginWithPasskey, passkeyLoginOptions } from './passkeys.js'
// #endif
// #if teams
import { handleTeams, listTeams, ownTeams, passOnTeams, readTeam } from './teams.js'
// #endif

export const ACCOUNT_ROUTES = [
  // #if email-password
  'password/change',
  // #endif
  'email/change',
  'account/delete',
  // #if jwt
  'refresh',
  // #endif
  // #if passkeys
  'passkeys/login/options',
  'passkeys/login',
  'passkeys/options',
  'passkeys/add',
  'passkeys/remove',
  // #endif
  // #if teams
  'teams/create',
  'teams/rename',
  'teams/delete',
  'teams/invite',
  'teams/invite/cancel',
  'teams/join',
  'teams/role',
  'teams/remove',
  // #endif
] as const
// #if passkeys | teams

/** What people read about their account. */
export const ACCOUNT_PAGES = [
  // #if passkeys
  'passkeys',
  // #endif
  // #if teams
  'teams',
  'teams/members',
  // #endif
] as const
// #endif

export interface AccountReply {
  status: number
  body: Record<string, unknown>
  /** The session is gone, so its cookie has to go too. */
  signedOut?: boolean
  // #if passkeys | email-password
  /** They signed in with this answer. */
  session?: { token: string; expiresAt: Date }
  // #endif
}

export const refuse = (status: number, error: string): AccountReply => ({ status, body: { error } })
export const done: AccountReply = { status: 200, body: { ok: true } }
const FRESH_MS = 1000 * 60 * 10

/** A stolen session must not be enough to take over or delete an account. Returns null when it is them. */
async function notThem(user: User, session: Session, password: unknown): Promise<AccountReply | null> {
  // #if email-password
  if (user.passwordHash) {
    if (!isText(password)) return refuse(400, 'password required')
    if (!(await confirmLimiter.take(`confirm:${user.id}`))) return refuse(429, 'rate-limited')
    if (!(await verifyPassword(user.passwordHash, password as string))) return refuse(403, 'password-wrong')
    await confirmLimiter.clear(`confirm:${user.id}`)
    return null
  }
  // #endif
  // no password to ask for, so they have to have signed in just now
  return Date.now() - session.createdAt.getTime() < FRESH_MS ? null : refuse(403, 'sign-in-again')
}

export async function handleAccount(
  rc: ResolvedAuthConfig,
  route: (typeof ACCOUNT_ROUTES)[number],
  sessionToken: string | null,
  body: Record<string, unknown>,
): Promise<AccountReply> {
  // #if passkeys
  if (route === 'passkeys/login/options') return passkeyLoginOptions(rc)
  if (route === 'passkeys/login') return loginWithPasskey(rc, body)
  // #endif
  const current = await validateRequest(rc.db, sessionToken)
  if (!current) return refuse(401, 'unauthorized')
  const { user, session } = current
  // #if jwt
  if (route === 'refresh') return { status: 200, body: { ...createAccessToken(user.id, session.id, rc.secret) } }
  // #endif
  // #if teams
  if (route.startsWith('teams/')) return handleTeams(rc, route, user, body)
  // #endif
  const notify = (message: string) =>
    sendEmail(buildNoticeEmail({ email: user.email, message }), rc.email).catch(console.error)
  // #if passkeys
  if (route.startsWith('passkeys/')) {
    // the challenge of 'passkeys/add' proves that they passed this for 'passkeys/options'
    const problem = route === 'passkeys/add' ? null : await notThem(user, session, body['password'])
    const reply = problem ?? (await handlePasskeys(rc, route, user, body))
    if (reply.status === 201) void notify('A passkey was added to your account. If this was not you, remove it and change your password.')
    return reply
  }
  // #endif

  // #if email-password
  if (route === 'password/change') {
    const { newPassword } = body
    if (!isText(newPassword)) return refuse(400, 'newPassword required')
    if (!isPasswordLength(newPassword as string, rc.rules)) return refuse(400, 'password-length')
    const problem = await notThem(user, session, body['password'])
    if (problem) return problem
    const passwordHash = await hashPassword(newPassword as string)
    await rc.db.deleteOtpTokensOfType(user.id, 'password-reset')
    const signedIn = await startSession(rc.db, await replacePassword(rc.db, user.id, { passwordHash }, session.id))
    void notify('The password of your account was changed.')
    return { ...done, session: { token: signedIn.token, expiresAt: signedIn.session.expiresAt } }
  }
  // #endif

  if (route === 'email/change') {
    if (!isText(body['email'])) return refuse(400, 'email required')
    const email = normalizeEmail(body['email'] as string)
    if (!isEmail(email)) return refuse(400, 'email-invalid')
    // signup rules, such as blocked domains, must not be avoidable by changing the address later
    if (rc.rules?.beforeSignup && !rc.rules.beforeEmailChange) return refuse(403, 'email-change-off')
    const refusal = await rc.rules?.beforeEmailChange?.(user, email)
    if (refusal) return refuse(refusal.status, refusal.error)
    const problem = await notThem(user, session, body['password'])
    if (problem) return problem
    // counted first, or anyone could test which addresses have an account
    if (!(await emailLimiter.take(`change:${user.id}`))) return refuse(429, 'rate-limited')
    if (await rc.db.findUserByEmail(email)) return refuse(409, 'email-taken')
    // the new address travels in the token, and the stored hash covers it
    const token = `${generateOtpToken()}.${Buffer.from(email).toString('base64url')}`
    await rc.db.deleteOtpTokensOfType(user.id, 'email-change')
    await rc.db.createOtpToken({
      userId: user.id,
      tokenHash: hashSessionToken(token),
      type: 'email-change',
      expiresAt: new Date(Date.now() + 1000 * 60 * 60), // 1 hour
    })
    const url = `${rc.basePath}/email/change/confirm?token=${token}`
    sendEmail(buildEmailChangeEmail({ email, url }), rc.email).catch(console.error)
    return done
  }

  const problem = await notThem(user, session, body['password'])
  if (problem) return problem
  // #if teams
  const teams = await ownTeams(rc.db, user.id)
  if (!teams) return refuse(409, 'team-needs-owner')
  // #endif
  // so your rule does not remove data while Stripe is away and the account has to stay
  await rc.checkDelete?.(user.id)
  // your rule comes before the end, because it can refuse, and a subscription that was ended does not come back
  await rc.rules?.beforeDelete?.(user)
  await rc.onDelete?.(user.id)
  // #if teams
  for (const id of teams) await rc.db.deleteTeam(id)
  // #endif
  await rc.db.deleteUser(user.id)
  // once more, for what another tab began meanwhile. From here on nobody is signed in any more
  await rc.onDelete?.(user.id).catch(console.error)
  // #if teams
  await passOnTeams(rc.db, user.id)
  // #endif
  void notify('Your account was deleted.')
  return { ...done, signedOut: true }
}

/**
 * The link in the email. It only works in the session that asked for it: otherwise someone could
 * be tricked into confirming their address for the account of another person.
 */
export async function confirmEmailChange(
  rc: ResolvedAuthConfig,
  sessionToken: string | null,
  token: unknown,
): Promise<AccountReply> {
  const current = await validateRequest(rc.db, sessionToken)
  if (!current) return refuse(401, 'unauthorized')
  if (!isText(token)) return refuse(400, 'token required')
  const { user } = current
  const otp = await rc.db.findOtpToken(hashSessionToken(token as string), 'email-change')
  if (!otp || otp.userId !== user.id) return refuse(400, 'token-invalid')
  if (!(await rc.db.deleteOtpToken(otp.id))) return refuse(400, 'token-invalid')
  if (otp.expiresAt < new Date()) return refuse(400, 'token-expired')
  const email = Buffer.from((token as string).split('.')[1] ?? '', 'base64url').toString()
  try {
    await rc.db.updateUser(user.id, { email, emailVerified: true })
  } catch (err) {
    if (await rc.db.findUserByEmail(email)) return refuse(409, 'email-taken')
    throw err
  }
  // links that went to the old address
  for (const type of ['password-reset', 'magic-link', 'email-verification'] as const) {
    await rc.db.deleteOtpTokensOfType(user.id, type)
  }
  const message = 'Your account now uses another email address. If this was not you, contact support.'
  sendEmail(buildNoticeEmail({ email: user.email, message }), rc.email).catch(console.error)
  return done
}
// #if passkeys | teams

export async function readAccount(
  rc: ResolvedAuthConfig,
  page: (typeof ACCOUNT_PAGES)[number],
  sessionToken: string | null,
  // #if teams
  teamId: unknown,
  // #endif
): Promise<AccountReply> {
  const user = (await validateRequest(rc.db, sessionToken))?.user
  if (!user) return refuse(401, 'unauthorized')
  // #if teams
  if (page === 'teams') return { status: 200, body: { teams: await listTeams(rc.db, user) } }
  if (page === 'teams/members') return readTeam(rc.db, user, teamId)
  // #endif
  // #if passkeys
  if (page === 'passkeys') {
    const passkeys = await rc.db.listPasskeys(user.id)
    return { status: 200, body: { passkeys: passkeys.map(({ id, name, createdAt }) => ({ id, name, createdAt })) } }
  }
  // #endif
  return refuse(404, 'not-found')
}
// #endif
