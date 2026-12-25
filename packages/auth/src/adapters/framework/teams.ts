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

/** The role of a user in a team, or null. Check it in every route of your own that touches data of a team. */
export async function teamRole(db: DatabaseAdapter, userId: string, teamId: unknown): Promise<TeamRole | null> {
  if (typeof teamId !== 'string') return null
  return (await db.findTeamMember(teamId, userId))?.role ?? null
}

const cleanName = (value: unknown) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: they have no place in a name or an email subject
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : ''

export async function listTeams(db: DatabaseAdapter, user: User): Promise<(Team & { role: TeamRole })[]> {
  const roles = new Map((await db.listTeamMembers({ userId: user.id })).map(m => [m.teamId, m.role]))
  return (await db.findTeams([...roles.keys()])).map(team => ({ ...team, role: roles.get(team.id)! }))
}

/** Outsiders get the same answer for a team that exists and one that does not. */
export async function readTeam(db: DatabaseAdapter, user: User, teamId: unknown): Promise<AccountReply> {
  const role = await teamRole(db, user.id, teamId)
  const [team] = role ? await db.findTeams([teamId as string]) : []
  if (!role || !team) return refuse(404, 'team-not-found')
  const members = await db.listTeamMembers({ teamId: team.id })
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
    const team: Team = { id: crypto.randomUUID(), name, createdAt: new Date() }
    await db.createTeam(team, { teamId: team.id, userId: user.id, role: 'owner', joinedAt: new Date() })
    return { status: 201, body: { team: { ...team, role: 'owner' } } }
  }

  if (route === 'teams/join') {
    const invite = typeof body['token'] === 'string' ? await db.findTeamInvite({ tokenHash: hashSessionToken(body['token']) }) : null
    if (!invite) return refuse(400, 'token-invalid')
    // a forwarded link must not let someone else in
    if (invite.email !== user.email) return refuse(403, 'invite-for-another-email')
    if (!(await db.deleteTeamInvite(invite.id))) return refuse(400, 'token-invalid')
    if (invite.expiresAt < new Date()) return refuse(400, 'token-expired')
    await db.addTeamMember({ teamId: invite.teamId, userId: user.id, role: invite.role, joinedAt: new Date() })
    return { status: 200, body: { teamId: invite.teamId } }
  }

  const invite = route === 'teams/invite/cancel' && typeof body['inviteId'] === 'string' ? await db.findTeamInvite({ id: body['inviteId'] }) : null
  const teamId = invite?.teamId ?? body['teamId']
  const role = await teamRole(db, user.id, teamId)
  const [team] = role ? await db.findTeams([teamId as string]) : []
  if (!role || !team) return refuse(404, 'team-not-found')
  const atLeast = (needed: TeamRole) => RANK[role] >= RANK[needed]

  if (route === 'teams/remove') {
    const target = await memberOf(db, team.id, body['userId'])
    if (!target) return refuse(404, 'member-not-found')
    if (target.role === 'owner') return refuse(403, 'owner-stays') // hand the team over or delete it
    // everyone may leave, and people remove those below them
    if (target.userId !== user.id && RANK[role] <= RANK[target.role]) return refuse(403, 'not-allowed')
    await db.removeTeamMember(team.id, target.userId)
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
      if (existing && (await db.findTeamMember(team.id, existing.id))) return refuse(409, 'already-member')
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
      const target = await memberOf(db, team.id, body['userId'])
      if (!target) return refuse(404, 'member-not-found')
      const wanted = body['role']
      if (wanted !== 'owner' && wanted !== 'admin' && wanted !== 'member') return refuse(400, 'role-invalid')
      if (target.userId === user.id) return refuse(403, 'owner-stays')
      if (wanted !== 'owner') return (await db.setTeamRole(team.id, target.userId, target.role, wanted)) ? done : refuse(409, 'try-again')
      // only one of two handovers at the same moment gets past this
      if (!(await db.setTeamRole(team.id, user.id, 'owner', 'admin'))) return refuse(403, 'not-allowed')
      const isHandedOver = await db.setTeamRole(team.id, target.userId, target.role, 'owner').catch(() => false)
      if (isHandedOver) return done
      await db.setTeamRole(team.id, user.id, 'admin', 'owner')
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

const memberOf = async (db: DatabaseAdapter, teamId: string, userId: unknown): Promise<TeamMember | null> =>
  typeof userId === 'string' ? db.findTeamMember(teamId, userId) : null

/** Before an account is deleted: the teams that go with it because nobody else is in them, or null if one needs a new owner first. */
export async function ownTeams(db: DatabaseAdapter, userId: string): Promise<string[] | null> {
  const owned = (await db.listTeamMembers({ userId })).filter(m => m.role === 'owner')
  const sizes = await Promise.all(owned.map(async m => (await db.listTeamMembers({ teamId: m.teamId })).length))
  return sizes.some(size => size > 1) ? null : owned.map(m => m.teamId)
}
