// Copied into a stamped project by stamp-check.mts. Runs every login flow against a real database.
import { dbAdapter } from './sedim/auth-adapter'
import { signupWithPassword, loginWithPassword, createPasswordResetToken, confirmPasswordReset, createMagicLink, verifyMagicLink, validateRequest, logout, startTotpSetup, enableTotp, disableTotp, completeTotpLogin, verifyBackupCode, handleOAuthCallback, revokeAllSessions } from './sedim/auth/adapters/framework/operations'
import { resolveConfig, discordProvider } from './sedim/auth/adapters/framework/framework-config'
import { generateTotpCode } from './sedim/auth/core/totp'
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
  const setup = ok(await startTotpSetup(db, u.user, S, 'app'), 'totp setup'); const now = Date.now()
  const t = ok(await enableTotp(db, S, u.user.id, setup.setupToken, generateTotpCode(setup.secret, now)), 'totp on')
  const again = ok(await createMagicLink(db, 'b@example.com'), 'magic link with 2fa'); is(ok(await verifyMagicLink(db, again.token), 'magic verify with 2fa').needsTotp, 'magic link asks for a code')
  ok(await completeTotpLogin(db, S, u.user.id, generateTotpCode(setup.secret, now + 30_000), '1'), 'totp'); ok(await verifyBackupCode(db, u.user.id, t.backupCodes[0]!), 'backup code')
  is(!(await verifyBackupCode(db, u.user.id, t.backupCodes[0]!)).ok, 'backup code once')
  ok(await disableTotp(db, S, u.user.id, t.backupCodes[1]!), 'totp off'); is(!(await db.findTotpCredential(u.user.id)), 'totp gone')
  globalThis.fetch = (async (url: string) => Response.json(String(url).includes('token') ? { access_token: 't' } : { id: '9', email: 'c@example.com', verified: true })) as typeof fetch
  const c = resolveConfig({ db, secret: S, providers: [discordProvider('i', 's')] })
  const o1 = ok(await handleOAuthCallback(db, c, 'discord', 'x', 'y'), 'oauth'), o2 = ok(await handleOAuthCallback(db, c, 'discord', 'x', 'y'), 'oauth again')
  is(o1.user.id === o2.user.id, 'oauth same user'); await revokeAllSessions(db, o1.user.id)
  const [team, invite] = [{ id: 't', name: 'T', ownerId: s.user.id, createdAt: new Date() }, { id: 'i', teamId: 't', email: 'b@example.com', role: 'member' as const, tokenHash: 'h', expiresAt: new Date() }]
  const member = { teamId: 't', userId: u.user.id, role: 'member' as const, joinedAt: new Date() }
  await db.createTeam(team, { ...member, userId: s.user.id, role: 'admin' }); await db.createTeamInvite(invite)
  is((await Promise.all([1, 2, 3].map(() => db.addTeamMember(member, 'i')))).every(Boolean), 'copies of joining a team'); is((await db.listTeamMembers({ teamId: 't' })).length === 2, 'team has two members')
  is(await db.setTeamOwner('t', s.user.id, u.user.id), 'hand over'); is(!(await db.setTeamOwner('t', s.user.id, u.user.id)), 'hand over once'); is((await db.findTeams({ ownerId: u.user.id })).length === 1, 'new owner')
  await db.deleteTeamInvite('i'); await db.removeTeamMember('t', u.user.id); is(!(await db.addTeamMember(member, 'i')), 'a used invitation')
  console.log('all flows ok')
}

await flow(dbAdapter)
