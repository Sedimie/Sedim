// src/sedim/auth/adapters/framework/teams.ts
// Teams: people who belong together, with invitations by email. A team has one owner.

import { generateOtpToken, hashSessionToken } from '../../core/generate-token.js'
import { buildTeamInviteEmail, sendEmail } from '../../core/email-transport.js'
import { emailLimiter, inviteLimiter } from '../../core/rate-limit.js'
import type { DatabaseAdapter, Team, TeamMember, TeamRole, User } from '../types.js'
import { type AccountReply, done, refuse } from './account.js'
import type { ResolvedAuthConfig } from './framework-config.js'
import { isEmail, normalizeEmail } from './operations.js'

const INVITE_MS = 1000 * 60 * 60 * 24 * 7
const RANK: Record<TeamRole, number> = { member: 1, admin: 2, owner: 3 }

// The team names its owner, so it always has exactly one, also after a crash in the middle of a handover
const roleIn = (team: Team, userId: string, member: TeamMember | null | undefined): TeamRole | null =>
  team.ownerId === userId ? 'owner' : (member?.role ?? null)

async function findTeam(db: DatabaseAdapter, userId: string, teamId: unknown): Promise<{ team: Team; role: TeamRole } | null> {
  if (typeof teamId !== 'string') return null
  const [[team], member] = await Promise.all([db.findTeams([teamId]), db.findTeamMember(teamId, userId)])
  const role = team && roleIn(team, userId, member)
  return role ? { team, role } : null
}

/** The role of a user in a team, or null. Check it in every route of your own that touches data of a team. */
export async function teamRole(db: DatabaseAdapter, userId: string, teamId: unknown): Promise<TeamRole | null> {
  return (await findTeam(db, userId, teamId))?.role ?? null
}

async function membersOf(db: DatabaseAdapter, team: Team): Promise<{ userId: string; role: TeamRole; joinedAt: Date }[]> {
  const members = await db.listTeamMembers({ teamId: team.id })
  // someone who left at the moment they became the owner
  const owner = members.some(m => m.userId === team.ownerId) ? [] : [{ userId: team.ownerId, role: 'owner' as const, joinedAt: team.createdAt }]
  return [...owner, ...members.map(m => ({ ...m, role: roleIn(team, m.userId, m)! }))]
}

const cleanName = (value: unknown) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: they have no place in a name or an email subject
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : ''

export async function listTeams(db: DatabaseAdapter, user: User): Promise<(Team & { role: TeamRole })[]> {
  const [members, owned] = await Promise.all([db.listTeamMembers({ userId: user.id }), db.findTeams({ ownerId: user.id })])
  const joined = await db.findTeams(members.map(m => m.teamId).filter(id => !owned.some(t => t.id === id)))
  return [...owned, ...joined].map(team => ({ ...team, role: roleIn(team, user.id, members.find(m => m.teamId === team.id))! }))
}

/** Outsiders get the same answer for a team that exists and one that does not. */
export async function readTeam(db: DatabaseAdapter, user: User, teamId: unknown): Promise<AccountReply> {
  const found = await findTeam(db, user.id, teamId)
  if (!found) return refuse(404, 'team-not-found')
  const { team, role } = found
  const members = await membersOf(db, team)
  // shortcut: one lookup per member, read them in one query for teams of many hundred
  const people = await Promise.all(members.map(m => db.findUserById(m.userId)))
  const invites = role === 'member' ? [] : (await db.listTeamInvites(team.id)).filter(i => i.expiresAt > new Date())
  return {
    status: 200,
    body: {
      team: { ...team, role },
      members: members.map((m, i) => ({ userId: m.userId, email: people[i]?.email ?? '', role: m.role, joinedAt: m.joinedAt })),
      invites: invites.map(({ id, email, role, expiresAt }) => ({ id, email, role, expiresAt })),
    },
  }
}

export async function handleTeams(rc: ResolvedAuthConfig, route: string, user: User, body: Record<string, unknown>): Promise<AccountReply> {
  const { db } = rc

  if (route === 'teams/create') {
    const name = cleanName(body['name'])
    if (!name || name.length > 60) return refuse(400, 'name-required')
    if (!(await inviteLimiter.take(`team:${user.id}`))) return refuse(429, 'rate-limited')
    const team: Team = { id: crypto.randomUUID(), name, ownerId: user.id, createdAt: new Date() }
    await db.createTeam(team, { teamId: team.id, userId: user.id, role: 'admin', joinedAt: new Date() })
    return { status: 201, body: { team: { ...team, role: 'owner' } } }
  }

  if (route === 'teams/join') {
    const invite = typeof body['token'] === 'string' ? await db.findTeamInvite({ tokenHash: hashSessionToken(body['token']) }) : null
    if (!invite) return refuse(400, 'token-invalid')
    // a forwarded link must not let someone else in
    if (invite.email !== user.email) return refuse(403, 'invite-for-another-email')
    if (invite.expiresAt < new Date()) return refuse(400, 'token-expired')
    // in this order a crash in between cannot use up the invitation of someone who did not get in
    const member: TeamMember = { teamId: invite.teamId, userId: user.id, role: invite.role, joinedAt: new Date() }
    if (!(await db.addTeamMember(member, invite.id))) return refuse(400, 'token-invalid')
    await db.deleteTeamInvite(invite.id)
    return { status: 200, body: { teamId: invite.teamId } }
  }

  const invite = route === 'teams/invite/cancel' && typeof body['inviteId'] === 'string' ? await db.findTeamInvite({ id: body['inviteId'] }) : null
  const teamId = invite?.teamId ?? body['teamId']
  const found = await findTeam(db, user.id, teamId)
  if (!found) return refuse(404, 'team-not-found')
  const { team, role } = found
  const atLeast = (needed: TeamRole) => RANK[role] >= RANK[needed]

  if (route === 'teams/remove') {
    const target = await memberOf(db, team, body['userId'])
    if (!target) return refuse(404, 'member-not-found')
    if (target.role === 'owner') return refuse(403, 'owner-stays') // hand the team over or delete it
    // everyone may leave, and people remove those below them
    if (target.userId !== user.id && RANK[role] <= RANK[target.role]) return refuse(403, 'not-allowed')
    // a crash while they joined may have left their invitation, and it would let them in again
    const email = (await db.findUserById(target.userId))?.email
    for (const old of await db.listTeamInvites(team.id)) if (old.email === email) await db.deleteTeamInvite(old.id)
    await db.removeTeamMember(team.id, target.userId)
    await passOnTeams(db, target.userId, team.id)
    return done
  }

  if (!atLeast('admin')) return refuse(403, 'not-allowed')
  switch (route) {
    case 'teams/rename': {
      const name = cleanName(body['name'])
      if (!name || name.length > 60) return refuse(400, 'name-required')
      await db.renameTeam(team.id, name)
      return done
    }

    case 'teams/invite': {
      const email = typeof body['email'] === 'string' ? normalizeEmail(body['email']) : ''
      if (!isEmail(email)) return refuse(400, 'email-invalid')
      const wanted = body['role'] ?? 'member'
      if (wanted !== 'member' && wanted !== 'admin') return refuse(400, 'role-invalid')
      if (wanted === 'admin' && !atLeast('owner')) return refuse(403, 'not-allowed')
      const existing = await db.findUserByEmail(email)
      if (existing && (await memberOf(db, team, existing.id))) return refuse(409, 'already-member')
      if (!(await inviteLimiter.take(`invite:${user.id}`)) || !(await emailLimiter.take(`invite:${team.id}:${email}`))) {
        return refuse(429, 'rate-limited')
      }
      // a new invitation replaces the old one
      for (const old of await db.listTeamInvites(team.id)) if (old.email === email) await db.deleteTeamInvite(old.id)
      const token = generateOtpToken()
      await db.createTeamInvite({
        id: crypto.randomUUID(),
        teamId: team.id,
        email,
        role: wanted,
        tokenHash: hashSessionToken(token),
        expiresAt: new Date(Date.now() + INVITE_MS),
      })
      const url = `${rc.appUrl}/join?token=${token}`
      sendEmail(buildTeamInviteEmail({ email, team: team.name, from: user.email, url }), rc.email).catch(console.error)
      return done
    }

    case 'teams/invite/cancel':
      if (invite) await db.deleteTeamInvite(invite.id)
      return done

    case 'teams/role': {
      if (!atLeast('owner')) return refuse(403, 'not-allowed')
      const target = await memberOf(db, team, body['userId'])
      if (!target) return refuse(404, 'member-not-found')
      const wanted = body['role']
      if (wanted !== 'owner' && wanted !== 'admin' && wanted !== 'member') return refuse(400, 'role-invalid')
      if (target.userId === user.id) return refuse(403, 'owner-stays')
      if (target.role === wanted) return done
      if (wanted !== 'owner') return (await db.setTeamRole(team.id, target.userId, wanted)) ? done : refuse(409, 'try-again')
      // only one of two handovers at the same moment gets past this
      if (!(await db.setTeamOwner(team.id, user.id, target.userId))) return refuse(403, 'not-allowed')
      // what they are once they hand it on
      await db.setTeamRole(team.id, target.userId, 'admin')
      if (await db.findTeamMember(team.id, target.userId)) return done
      // they left at the same moment
      await passOn(db, team.id, target.userId, user.id)
      return refuse(409, 'try-again')
    }

    case 'teams/delete':
      if (!atLeast('owner')) return refuse(403, 'not-allowed')
      await db.deleteTeam(team.id)
      return done

    default:
      return refuse(404, 'not-found')
  }
}

async function memberOf(db: DatabaseAdapter, team: Team, userId: unknown): Promise<{ userId: string; role: TeamRole } | null> {
  if (typeof userId !== 'string') return null
  const role = roleIn(team, userId, await db.findTeamMember(team.id, userId))
  return role && { userId, role }
}

/** After someone left a team or deleted their account: it may have been handed to them at the same moment. */
export async function passOnTeams(db: DatabaseAdapter, userId: string, onlyTeamId?: string): Promise<void> {
  for (const team of await db.findTeams({ ownerId: userId })) {
    if (onlyTeamId && team.id !== onlyTeamId) continue
    // when they only left, the handover gives it back to an owner who is not in the list, see membersOf
    if (!(await passOn(db, team.id, userId)) && !onlyTeamId) await db.deleteTeam(team.id)
  }
}

/** Gives a team to someone who is in it, to `back` if possible. False if nobody is left. */
async function passOn(db: DatabaseAdapter, teamId: string, from: string, back?: string): Promise<boolean> {
  for (let owner = from; ; ) {
    const members = (await db.listTeamMembers({ teamId })).filter(m => m.userId !== owner)
    const next = members.find(m => m.userId === back) ?? members.find(m => m.role === 'admin') ?? members[0]
    if (!next) return back !== undefined && back !== owner && (await db.setTeamOwner(teamId, owner, back))
    // if another request was faster, that one does the rest
    if (!(await db.setTeamOwner(teamId, owner, next.userId))) return true
    if (await db.findTeamMember(teamId, next.userId)) return true
    // they left as well, after the list was read
    owner = next.userId
  }
}

/** Before an account is deleted: the teams that go with it because nobody else is in them, or null if one needs a new owner first. */
export async function ownTeams(db: DatabaseAdapter, userId: string): Promise<string[] | null> {
  const owned = await db.findTeams({ ownerId: userId })
  const members = await Promise.all(owned.map(team => db.listTeamMembers({ teamId: team.id })))
  return members.flat().some(m => m.userId !== userId) ? null : owned.map(team => team.id)
}
