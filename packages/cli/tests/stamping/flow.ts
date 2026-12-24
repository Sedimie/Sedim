// Copied into a stamped project by stamp-check.mts. Runs every login flow against a real database.
import { dbAdapter } from './sedim/auth-adapter'
import { signupWithPassword, loginWithPassword, createPasswordResetToken, confirmPasswordReset, createMagicLink, verifyMagicLink, validateRequest, logout, setupTotp, completeTotpLogin, verifyBackupCode, handleOAuthCallback, revokeAllSessions } from './sedim/auth/adapters/framework/operations'
import { resolveConfig, discordProvider } from './sedim/auth/adapters/framework/framework-config'
import { generateTotpSecret, generateTotpCode } from './sedim/auth/core/totp'
import type { DatabaseAdapter } from './sedim/auth/adapters/types'
type R<T> = { ok: true; data: T } | { ok: false; error: string }
async function flow(db: DatabaseAdapter) {
  const ok = <T>(r: R<T>, step: string): T => { if (!r.ok) throw new Error(`${step}: ${r.error}`); return r.data }
  const is = (v: unknown, step: string) => { if (!v) throw new Error(step) }
  const S = 's'.repeat(32), E = 'a@example.com'
  const s = ok(await signupWithPassword(db, '1', E, 'password one'), 'signup')
  is(await validateRequest(db, s.token), 'session'); is(!(await loginWithPassword(db, '1', E, 'nope')).ok, 'wrong password')
  const l = ok(await loginWithPassword(db, '1', E, 'password one'), 'login')
  await logout(db, l.session.id); await logout(db, l.session.id); is(!(await validateRequest(db, l.token)), 'logout')
  const reset = ok(await createPasswordResetToken(db, E), 'reset'); ok(await confirmPasswordReset(db, reset.token, 'password two'), 'confirm')
  is(!(await validateRequest(db, s.token)), 'reset ends sessions'); ok(await loginWithPassword(db, '1', E, 'password two'), 'login after reset')
  const m = ok(await createMagicLink(db, 'b@example.com'), 'magic link'); const u = ok(await verifyMagicLink(db, m.token), 'magic verify')
  is(!(await verifyMagicLink(db, m.token)).ok, 'magic link once')
  const secret = generateTotpSecret(); const t = await setupTotp(db, u.user.id, secret, S)
  ok(await completeTotpLogin(db, S, u.user.id, generateTotpCode(secret), '1'), 'totp'); ok(await verifyBackupCode(db, u.user.id, t.backupCodes[0]!), 'backup code')
  is(!(await verifyBackupCode(db, u.user.id, t.backupCodes[0]!)).ok, 'backup code once')
  globalThis.fetch = (async (url: string) => Response.json(String(url).includes('token') ? { access_token: 't' } : { id: '9', email: 'c@example.com', verified: true })) as typeof fetch
  const c = resolveConfig({ db, secret: S, providers: [discordProvider('i', 's')] })
  const o1 = ok(await handleOAuthCallback(db, c, 'discord', 'x', 'y'), 'oauth'), o2 = ok(await handleOAuthCallback(db, c, 'discord', 'x', 'y'), 'oauth again')
  is(o1.user.id === o2.user.id, 'oauth same user'); await revokeAllSessions(db, o1.user.id)
  console.log('all flows ok')
}

await flow(dbAdapter)
