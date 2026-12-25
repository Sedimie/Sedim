// src/sedim/auth/adapters/framework/account.ts
// What signed-in people do with their own account, the same for every framework.

import { generateOtpToken, hashSessionToken } from '../../core/generate-token.js'
import { buildEmailChangeEmail, buildNoticeEmail, sendEmail } from '../../core/email-transport.js'
import { confirmLimiter, emailLimiter } from '../../core/rate-limit.js'
// #if email-password
import { hashPassword, verifyPassword } from '../../core/hash-password.js'
// #endif
import type { Session } from '../../core/session.js'
import type { User } from '../types.js'
import type { ResolvedAuthConfig } from './framework-config.js'
import { isEmail, isPasswordLength, isText, normalizeEmail, validateRequest } from './operations.js'

export const ACCOUNT_ROUTES = [
  // #if email-password
  'password/change',
  // #endif
  'email/change',
  'account/delete',
] as const

export interface AccountReply {
  status: number
  body: Record<string, unknown>
  /** The session is gone, so its cookie has to go too. */
  signedOut?: boolean
}

const refuse = (status: number, error: string): AccountReply => ({ status, body: { error } })
const done: AccountReply = { status: 200, body: { ok: true } }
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
  const current = await validateRequest(rc.db, sessionToken)
  if (!current) return refuse(401, 'unauthorized')
  const { user, session } = current
  const notify = (message: string) =>
    sendEmail(buildNoticeEmail({ email: user.email, message }), rc.email).catch(console.error)

  // #if email-password
  if (route === 'password/change') {
    const { newPassword } = body
    if (!isText(newPassword)) return refuse(400, 'newPassword required')
    if (!isPasswordLength(newPassword as string, rc.rules)) return refuse(400, 'password-length')
    const problem = await notThem(user, session, body['password'])
    if (problem) return problem
    await rc.db.updateUser(user.id, { passwordHash: await hashPassword(newPassword as string) })
    await rc.db.deleteOtpTokensOfType(user.id, 'password-reset')
    for (const other of await rc.db.findAllUserSessions(user.id)) {
      if (other.id !== session.id) await rc.db.deleteSessionById(other.id)
    }
    void notify('The password of your account was changed.')
    return done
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
    if (await rc.db.findUserByEmail(email)) return refuse(409, 'email-taken')
    if (!(await emailLimiter.take(`change:${user.id}`))) return refuse(429, 'rate-limited')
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
  await rc.rules?.beforeDelete?.(user)
  await rc.db.deleteUser(user.id)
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
