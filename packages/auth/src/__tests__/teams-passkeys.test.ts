import { createClient } from '@libsql/client'
import { and, eq, lt } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/libsql'
import { generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDrizzleAdapter } from '../adapters/drizzle.js'
import { type ACCOUNT_ROUTES, handleAccount, readAccount } from '../adapters/framework/account.js'
import { resolveConfig } from '../adapters/framework/framework-config.js'
import { confirmPasswordReset, createPasswordResetToken, signupWithPassword, validateRequest } from '../adapters/framework/operations.js'
import type { DatabaseAdapter } from '../adapters/types.js'
import { InMemoryRateLimitStore } from '../core/rate-limit-store.js'
import { setRateLimitStore } from '../core/rate-limit.js'
import { hasPermission, requireRole } from '../core/rbac.js'
import * as schema from '../schema/drizzle-sqlite.js'
import { passkeyDevice } from '../templates/passkey-device.js'

type Route = (typeof ACCOUNT_ROUTES)[number]
const password = 'correct horse battery'
const ORIGIN = 'http://localhost:3000'
vi.setConfig({ testTimeout: 20_000 })
let db: DatabaseAdapter
let rc: ReturnType<typeof resolveConfig>
let mails: { to: string; text: string; html: string }[] = []
let n = 0

beforeAll(async () => {
  const client = createClient({ url: ':memory:' })
  for (const s of await generateSQLiteMigration(await generateSQLiteDrizzleJson({}), await generateSQLiteDrizzleJson({ ...schema }))) await client.execute(s)
  db = createDrizzleAdapter(drizzle(client), schema.authSchema, eq, and, lt)
  rc = resolveConfig({ db, secret: 's'.repeat(32), rules: { sendEmail: mail => void mails.push(mail) } })
}, 60_000)
beforeEach(() => {
  setRateLimitStore(new InMemoryRateLimitStore())
  mails = []
})

async function person(name: string) {
  const email = `${name}${++n}@example.com`
  const r = await signupWithPassword(db, `ip${n}`, email, password)
  if (!r.ok) throw new Error(r.error)
  const { token, user } = r.data
  return {
    id: user.id, email, token,
    // biome-ignore lint/suspicious/noExplicitAny: answers differ per route
    post: (route: Route, body: Record<string, unknown> = {}) => handleAccount(rc, route, token, body) as Promise<{ status: number; body: any; session?: { token: string } }>,
    // biome-ignore lint/suspicious/noExplicitAny: answers differ per page
    get: (page: 'passkeys' | 'teams' | 'teams/members', teamId?: string) => readAccount(rc, page, token, teamId) as Promise<{ status: number; body: any }>,
  }
}
type Person = Awaited<ReturnType<typeof person>>
const inviteToken = (to: string) => mails.findLast(m => m.to === to)!.text.match(/token=(\S+)/)![1]!

describe('teams', () => {
  async function team(owner: Person) {
    return (await owner.post('teams/create', { name: 'Acme' })).body.team.id as string
  }
  async function join(owner: Person, teamId: string, who: Person, role = 'member') {
    expect((await owner.post('teams/invite', { teamId, email: who.email.toUpperCase(), role })).status).toBe(200)
    expect((await who.post('teams/join', { token: inviteToken(who.email) })).status).toBe(200)
  }

  it('invites by email, once, and only the invited person', async () => {
    const [ann, bob, eve] = [await person('ann'), await person('bob'), await person('eve')]
    const teamId = await team(ann)
    await ann.post('teams/invite', { teamId, email: bob.email })
    const token = inviteToken(bob.email)
    expect(await eve.post('teams/join', { token })).toMatchObject({ status: 403, body: { error: 'invite-for-another-email' } })
    // copies of one request may all succeed, but they let one person in, and afterwards the link is used up
    const tries = await Promise.all([1, 2, 3].map(() => bob.post('teams/join', { token })))
    expect(tries.some(t => t.status === 200)).toBe(true)
    expect((await bob.post('teams/join', { token })).status).toBe(400)
    expect((await bob.get('teams')).body.teams).toMatchObject([{ id: teamId, name: 'Acme', role: 'member' }])
    expect((await ann.get('teams/members', teamId)).body.members).toHaveLength(2)
    expect((await ann.post('teams/invite', { teamId, email: bob.email })).status).toBe(409)
  })

  it('a cancelled, replaced or expired invitation does not work', async () => {
    const [ann, bob] = [await person('ann'), await person('bob')]
    const teamId = await team(ann)
    await ann.post('teams/invite', { teamId, email: bob.email })
    const first = inviteToken(bob.email)
    await ann.post('teams/invite', { teamId, email: bob.email })
    expect((await bob.post('teams/join', { token: first })).status).toBe(400)
    const { invites } = (await ann.get('teams/members', teamId)).body
    expect(invites).toHaveLength(1)
    expect(JSON.stringify(invites)).not.toContain('tokenHash')
    vi.useFakeTimers({ now: Date.now() + 8 * 86_400_000, toFake: ['Date'] })
    try {
      expect((await bob.post('teams/join', { token: inviteToken(bob.email) })).body.error).toBe('token-expired')
    } finally {
      vi.useRealTimers()
    }
    await ann.post('teams/invite', { teamId, email: bob.email })
    const [open] = (await ann.get('teams/members', teamId)).body.invites
    expect((await bob.post('teams/invite/cancel', { inviteId: open.id })).status).toBe(404)
    expect((await ann.post('teams/invite/cancel', { inviteId: open.id })).status).toBe(200)
    expect((await bob.post('teams/join', { token: inviteToken(bob.email) })).status).toBe(400)
  })

  it('keeps outsiders out and everyone within their role', async () => {
    const [ann, adam, max, eve] = [await person('ann'), await person('adam'), await person('max'), await person('eve')]
    const teamId = await team(ann)
    await join(ann, teamId, adam, 'admin')
    await join(ann, teamId, max)
    expect((await eve.get('teams/members', teamId)).status).toBe(404)
    for (const route of ['teams/rename', 'teams/delete', 'teams/invite', 'teams/role', 'teams/remove'] as const) {
      expect((await eve.post(route, { teamId, name: 'x', email: eve.email, userId: max.id, role: 'admin' })).status, route).toBe(404)
      expect((await max.post(route, { teamId, name: 'x', email: eve.email, userId: adam.id, role: 'admin' })).status, route).toBe(403)
    }
    expect((await adam.post('teams/invite', { teamId, email: eve.email, role: 'admin' })).status).toBe(403)
    expect((await adam.post('teams/invite', { teamId, email: eve.email, role: 'owner' })).status).toBe(400)
    expect((await adam.post('teams/role', { teamId, userId: adam.id, role: 'owner' })).status).toBe(403)
    expect((await adam.post('teams/remove', { teamId, userId: ann.id })).status).toBe(403)
    expect((await adam.post('teams/delete', { teamId })).status).toBe(403)
    expect((await max.get('teams/members', teamId)).body.invites).toEqual([])
    expect((await adam.post('teams/remove', { teamId, userId: max.id })).status).toBe(200)
    expect((await max.get('teams/members', teamId)).status).toBe(404)
    expect((await adam.post('teams/remove', { teamId, userId: adam.id })).status).toBe(200)
  })

  it('always has one owner, also when accounts are deleted', async () => {
    const [ann, bob] = [await person('ann'), await person('bob')]
    const [teamId, alone] = [await team(ann), await team(ann)]
    await join(ann, teamId, bob)
    expect((await ann.post('teams/remove', { teamId, userId: ann.id })).body.error).toBe('owner-stays')
    expect((await ann.post('teams/role', { teamId, userId: ann.id, role: 'member' })).status).toBe(403)
    expect(await ann.post('account/delete', { password })).toMatchObject({ status: 409, body: { error: 'team-needs-owner' } })
    expect((await ann.post('teams/role', { teamId, userId: bob.id, role: 'owner' })).status).toBe(200)
    expect((await ann.get('teams/members', teamId)).body.members.map((m: { role: string }) => m.role).sort()).toEqual(['admin', 'owner'])
    expect((await ann.post('account/delete', { password })).status).toBe(200)
    expect(await db.findTeams([alone])).toEqual([])
    expect((await bob.get('teams/members', teamId)).body.members).toHaveLength(1)
  })

  it('the role someone already has is fine, also where MySQL counts no changed rows', async () => {
    const [ann, ben] = [await person('ann'), await person('ben')]
    const teamId = await team(ann)
    await join(ann, teamId, ben)
    const unchanged = vi.spyOn(db, 'setTeamRole').mockResolvedValue(false)
    expect((await ann.post('teams/role', { teamId, userId: ben.id, role: 'member' })).status).toBe(200)
    unchanged.mockRestore()
  })

  it('a team stays when the next owner leaves at that moment, also if a crash took the owner off the list', async () => {
    const [ann, ben] = [await person('ann'), await person('ben')]
    const teamId = await team(ann)
    await join(ann, teamId, ben)
    await db.removeTeamMember(teamId, ann.id)
    // ben was still a member when his request to leave came in
    const { removeTeamMember, setTeamOwner } = db
    let handover: Promise<{ status: number }> | undefined
    db.removeTeamMember = async (...args) => {
      db.removeTeamMember = removeTeamMember
      let handedOver = () => {}
      const isHis = new Promise<void>(resolve => (handedOver = resolve))
      let hasLeft = () => {}
      const isGone = new Promise<void>(resolve => (hasLeft = resolve))
      gone = hasLeft
      db.setTeamOwner = async (...owner) => {
        db.setTeamOwner = setTeamOwner
        const isDone = await setTeamOwner(...owner)
        handedOver()
        await isGone
        return isDone
      }
      handover = ann.post('teams/role', { teamId, userId: ben.id, role: 'owner' })
      await isHis
      await removeTeamMember(...args)
    }
    let gone = () => {}
    expect((await ben.post('teams/remove', { teamId, userId: ben.id })).status).toBe(200)
    gone()
    expect((await handover!).status).toBe(409)
    expect((await ann.get('teams/members', teamId)).body.members).toMatchObject([{ userId: ann.id, role: 'owner' }])
  })

  it('a team does not come back to an owner who has left as well', async () => {
    const [ann, bob, cat] = [await person('ann'), await person('bob'), await person('cat')]
    const teamId = await team(ann)
    for (const p of [bob, cat]) await join(ann, teamId, p)
    const { setTeamOwner, listTeamMembers } = db
    db.setTeamOwner = async (...input) => {
      db.setTeamOwner = setTeamOwner
      const isDone = await setTeamOwner(...input)
      await db.removeTeamMember(teamId, bob.id)
      // ann leaves right after the list was read that still has her
      db.listTeamMembers = async by => {
        db.listTeamMembers = listTeamMembers
        const members = await listTeamMembers(by)
        await db.removeTeamMember(teamId, ann.id)
        return members
      }
      return isDone
    }
    expect((await ann.post('teams/role', { teamId, userId: bob.id, role: 'owner' })).status).toBe(409)
    expect((await ann.get('teams/members', teamId)).status).toBe(404)
    expect((await cat.get('teams/members', teamId)).body.members).toMatchObject([{ userId: cat.id, role: 'owner' }])
  })

  it('two handovers at once leave one owner', async () => {
    const [ann, bob, cat] = [await person('ann'), await person('bob'), await person('cat')]
    const teamId = await team(ann)
    for (const p of [bob, cat]) await join(ann, teamId, p)
    const tries = await Promise.all([bob, cat].map(p => ann.post('teams/role', { teamId, userId: p.id, role: 'owner' })))
    expect(tries.map(t => t.status).sort()).toEqual([200, 403])
    expect((await bob.get('teams/members', teamId)).body.members.filter((m: { role: string }) => m.role === 'owner')).toHaveLength(1)
  })

  it('a team never goes to someone who leaves or deletes their account at that moment', async () => {
    const [ann, bob] = [await person('ann'), await person('bob')]
    const teamId = await team(ann)
    await join(ann, teamId, bob)
    const { setTeamOwner } = db
    db.setTeamOwner = async (...input) => {
      db.setTeamOwner = setTeamOwner
      await db.removeTeamMember(teamId, bob.id)
      return setTeamOwner(...input)
    }
    expect((await ann.post('teams/role', { teamId, userId: bob.id, role: 'owner' })).status).toBe(409)
    expect((await ann.get('teams/members', teamId)).body.team.role).toBe('owner')
    await join(ann, teamId, bob)
    const { removeTeamMember } = db
    db.removeTeamMember = async (...input) => {
      db.removeTeamMember = removeTeamMember
      await setTeamOwner(teamId, ann.id, bob.id)
      return removeTeamMember(...input)
    }
    expect((await bob.post('teams/remove', { teamId, userId: bob.id })).status).toBe(200)
    expect((await bob.get('teams/members', teamId)).status).toBe(404)
    expect((await ann.get('teams/members', teamId)).body.team.role).toBe('owner')
    await join(ann, teamId, bob)
    const { deleteUser } = db
    db.deleteUser = async id => {
      db.deleteUser = deleteUser
      await setTeamOwner(teamId, ann.id, id)
      return deleteUser(id)
    }
    expect((await bob.post('account/delete', { password })).status).toBe(200)
    expect((await ann.get('teams/members', teamId)).body.team.role).toBe('owner')
  })

  it('an invitation left by a crash does not let a removed person back in', async () => {
    const [ann, bob] = [await person('ann'), await person('bob')]
    const teamId = await team(ann)
    await ann.post('teams/invite', { teamId, email: bob.email })
    const token = inviteToken(bob.email)
    await db.addTeamMember({ teamId, userId: bob.id, role: 'member', joinedAt: new Date() }, (await db.listTeamInvites(teamId))[0]!.id)
    expect((await ann.post('teams/remove', { teamId, userId: bob.id })).status).toBe(200)
    expect((await bob.post('teams/join', { token })).status).toBe(400)
  })

  it('keeps the teams when your beforeDelete rule fails', async () => {
    const ann = await person('ann')
    const teamId = await team(ann)
    const failing = { ...rc, rules: { ...rc.rules, beforeDelete: () => Promise.reject(new Error('no')) } }
    await expect(handleAccount(failing, 'account/delete', ann.token, { password })).rejects.toThrow('no')
    expect(await db.findTeams([teamId])).toHaveLength(1)
  })

  it('names cannot add HTML or headers to the email', async () => {
    const ann = await person('ann')
    const { id } = (await ann.post('teams/create', { name: '<b>x</b>\r\nBcc: a@b.io' })).body.team
    await ann.post('teams/invite', { teamId: id, email: 'new@example.com' })
    expect(mails[0]!.html).not.toContain('<b>')
    expect(JSON.stringify(mails[0])).not.toContain('\\r')
  })
})

describe('passkeys', () => {
  async function withPasskey(origin = ORIGIN) {
    const ann = await person('ann')
    const device = passkeyDevice(origin)
    const asked = await ann.post('passkeys/options', { password })
    const added = await ann.post('passkeys/add', { name: 'Laptop', response: device.register(asked.body.options) })
    return { ann, device, asked, added }
  }
  const visit = (route: Route, body: Record<string, unknown> = {}) =>
    // biome-ignore lint/suspicious/noExplicitAny: answers differ per route
    handleAccount(rc, route, null, body) as Promise<{ status: number; body: any; session?: { token: string } }>
  const options = async () => (await visit('passkeys/login/options')).body.options

  it('adds one with the password, and signs in with it', async () => {
    const { ann, device, added } = await withPasskey()
    expect(added.status).toBe(201)
    expect(mails.at(-1)!.text).toContain('passkey was added')
    const answer = await visit('passkeys/login', { response: device.signIn(await options()) })
    expect(answer.status).toBe(200)
    expect(answer.body.user).toMatchObject({ email: ann.email })
    expect(JSON.stringify(answer.body)).not.toContain('passwordHash')
    expect((await validateRequest(db, answer.session!.token))?.user.id).toBe(ann.id)
  })

  it('needs the password to add or remove one', async () => {
    const { ann, device, added } = await withPasskey()
    expect((await ann.post('passkeys/options')).status).toBe(400)
    expect((await ann.post('passkeys/options', { password: 'wrong wrong' })).status).toBe(403)
    const { id } = added.body.passkey
    expect((await ann.post('passkeys/remove', { id })).status).toBe(400)
    const eve = await person('eve')
    expect((await eve.post('passkeys/remove', { id, password })).status).toBe(404)
    expect((await ann.post('passkeys/remove', { id, password })).status).toBe(200)
    expect((await visit('passkeys/login', { response: device.signIn(await options()) })).status).toBe(401)
  })

  it('refuses replays, other sites, forged challenges and a sign-in without the fingerprint', async () => {
    const { device, added, asked } = await withPasskey()
    const response = device.signIn(await options())
    const tries = await Promise.all([1, 2].map(() => visit('passkeys/login', { response })))
    expect(tries.map(t => t.status).sort()).toEqual([200, 401])
    const refused = async (r: unknown) => expect((await visit('passkeys/login', { response: r })).status).toBe(401)
    await refused(device.signIn(await options(), 0x01)) // present, but not verified
    await refused(device.signIn({ ...(await options()), rpId: 'evil.example' }))
    await refused(device.signIn({ challenge: Buffer.from(`${Date.now() + 9e5}.abc.def`).toString('base64url'), rpId: 'localhost' }))
    await refused(device.signIn({ challenge: asked.body.options.challenge, rpId: 'localhost' })) // made for adding one
    await refused({ ...passkeyDevice(ORIGIN).signIn(await options()), id: added.body.passkey.id })
    for (const junk of [undefined, null, 'x', {}, { id: 5 }, { id: added.body.passkey.id }]) await refused(junk)
    expect((await withPasskey('https://evil.example')).added.status).toBe(400)
  })

  it('a challenge for one account cannot add a passkey to another', async () => {
    const [ann, eve] = [await person('ann'), await person('eve')]
    const { options } = (await eve.post('passkeys/options', { password })).body
    expect((await ann.post('passkeys/add', { response: passkeyDevice(ORIGIN).register(options) })).status).toBe(400)
  })

  it('goes when the owner of an unconfirmed address takes the account back', async () => {
    const { ann, device } = await withPasskey()
    const reset = await createPasswordResetToken(db, ann.email)
    if (!reset.ok) throw new Error(reset.error)
    expect((await confirmPasswordReset(db, reset.data.token, 'a brand new password')).ok).toBe(true)
    expect((await visit('passkeys/login', { response: device.signIn(await options()) })).status).toBe(401)
  })
})

it('everyone starts as user, and a role you set in the database counts', async () => {
  const ann = await person('ann')
  const read = async () => (await validateRequest(db, ann.token))!.user
  expect(requireRole(await read(), 'admin')).toBe(false)
  await signupWithPassword(db, 'ip-role', 'role@example.com', password, {}, { role: 'admin' })
  expect((await db.findUserByEmail('role@example.com'))?.role).toBe('user')
  await db.updateUser(ann.id, { role: 'admin' } as never)
  expect(requireRole(await read(), 'admin')).toBe(true)
  expect(hasPermission(await read(), 'delete', 'post')).toBe(true)
})
