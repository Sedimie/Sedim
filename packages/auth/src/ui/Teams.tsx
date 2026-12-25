'use client'

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  cancelInvite, createTeam, deleteTeam, getSession, getTeam, inviteToTeam, joinTeam, listTeams, removeFromTeam, setTeamRole,
} from './auth-client'
import type { AuthError, AuthResult, TeamDetails, TeamInfo, TeamRole } from './auth-client'
import { s } from './form-styles'

/** The teams of the signed-in user, with their members and invitations. */
export function Teams() {
  const [me, setMe] = useState<string | null>(null)
  const [teams, setTeams] = useState<TeamInfo[]>([])
  const [open, setOpen] = useState<TeamDetails | null>(null)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<TeamRole>('member')
  const [error, setError] = useState<AuthError | null>(null)
  const [notice, setNotice] = useState('')
  const [loading, setLoading] = useState(false)

  const show = useCallback(async (teamId: string | null) => {
    const list = await listTeams()
    if (!list.ok) return setError(list.error)
    setTeams(list.data.teams)
    const id = teamId ?? list.data.teams[0]?.id
    const details = id ? await getTeam(id) : null
    setOpen(details?.ok ? details.data : null)
  }, [])

  useEffect(() => {
    void getSession().then(user => setMe(user?.id ?? null))
    void show(null)
  }, [show])

  async function run(action: () => Promise<AuthResult<unknown>>, message = '', next: string | null = open?.team.id ?? null) {
    setError(null)
    setNotice('')
    setLoading(true)
    const result = await action()
    if (result.ok) {
      setNotice(message)
      await show(next)
    } else setError(result.error)
    setLoading(false)
    return result.ok
  }

  async function create(e: FormEvent) {
    e.preventDefault()
    const result = await createTeam(name)
    if (!result.ok) return setError(result.error)
    setName('')
    setError(null)
    await show(result.data.team.id)
  }

  async function invite(e: FormEvent) {
    e.preventDefault()
    if (await run(() => inviteToTeam(open!.team.id, email, role), `Invitation sent to ${email}.`)) setEmail('')
  }

  const mine = open?.team.role
  return (
    <div style={s.stack}>
      {teams.length > 1 && (
        <label style={s.label}>
          Team
          <select value={open?.team.id} onChange={e => void show(e.target.value)} style={s.input}>
            {teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>
      )}

      {open && (
        <>
          <h2 style={s.heading}>{open.team.name}</h2>
          <ul style={s.list}>
            {open.members.map(m => (
              <li key={m.userId} style={s.row}>
                <span>{m.email}</span>
                <span style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                  {mine === 'owner' && m.userId !== me ? (
                    <select aria-label={`Role of ${m.email}`} value={m.role} disabled={loading} style={s.quiet}
                      onChange={e => {
                        const next = e.target.value as TeamRole
                        if (next === 'owner' && !window.confirm(`Hand the team over to ${m.email}? You become an admin.`)) return
                        void run(() => setTeamRole(open.team.id, m.userId, next))
                      }}>
                      <option value="member">Member</option>
                      <option value="admin">Admin</option>
                      <option value="owner">Owner</option>
                    </select>
                  ) : <span style={s.text}>{m.role}</span>}
                  {m.role !== 'owner' && (m.userId === me || mine === 'owner' || (mine === 'admin' && m.role === 'member')) && (
                    <button type="button" style={s.quiet} disabled={loading} aria-label={m.userId === me ? 'Leave the team' : `Remove ${m.email}`}
                      onClick={() => run(() => removeFromTeam(open.team.id, m.userId), '', m.userId === me ? null : open.team.id)}>
                      {m.userId === me ? 'Leave' : 'Remove'}
                    </button>
                  )}
                </span>
              </li>
            ))}
            {open.invites.map(i => (
              <li key={i.id} style={s.row}>
                <span>{i.email} <span style={s.text}>invited as {i.role}</span></span>
                <button type="button" style={s.quiet} disabled={loading} aria-label={`Cancel the invitation of ${i.email}`} onClick={() => run(() => cancelInvite(i.id))}>
                  Cancel
                </button>
              </li>
            ))}
          </ul>
          {mine !== 'member' && (
            <form onSubmit={invite} style={s.stack}>
              <label style={s.label}>
                Invite by email
                <input type="email" value={email} onChange={e => setEmail(e.target.value)} required disabled={loading} style={s.input} />
              </label>
              {mine === 'owner' && (
                <label style={s.label}>
                  Role
                  <select value={role} onChange={e => setRole(e.target.value as TeamRole)} style={s.input}>
                    <option value="member">Member</option>
                    <option value="admin">Admin, can invite and remove members</option>
                  </select>
                </label>
              )}
              <button type="submit" style={s.button} disabled={loading}>Send invitation</button>
            </form>
          )}
        </>
      )}

      {notice && <p role="status" style={s.text}>{notice}</p>}
      {error && <p role="alert" style={s.error}>{errorMessage(error)}</p>}

      <form onSubmit={create} style={s.stack}>
        <label style={s.label}>
          {teams.length > 0 ? 'New team' : 'Name your first team'}
          <input value={name} onChange={e => setName(e.target.value)} required maxLength={60} style={s.input} />
        </label>
        <button type="submit" style={{ ...s.quiet, padding: '0.625rem 1rem', width: '100%' }}>Create team</button>
      </form>

      {mine === 'owner' && (
        <button type="button" style={{ ...s.quiet, color: 'var(--auth-error-fg, #b91c1c)' }} disabled={loading}
          onClick={() => window.confirm(`Delete ${open!.team.name}? This cannot be undone.`) && run(() => deleteTeam(open!.team.id), '', null)}>
          Delete {open!.team.name}
        </button>
      )}
    </div>
  )
}

/** For the page that invitations link to. Takes the token from the address. */
export function JoinTeam({ redirectTo = '/teams' }: { redirectTo?: string }) {
  const [error, setError] = useState<AuthError | null>(null)
  const [loading, setLoading] = useState(false)

  // a button, because mail scanners open links and an invitation works once
  async function join() {
    setLoading(true)
    const result = await joinTeam(new URLSearchParams(window.location.search).get('token') ?? '')
    setLoading(false)
    if (result.ok) window.location.href = redirectTo
    else setError(result.error)
  }

  return (
    <div style={s.stack}>
      <p style={s.text}>You were invited to a team. Join it with the account that has the invited email address.</p>
      {error && <p role="alert" style={s.error}>{errorMessage(error)}</p>}
      {error === 'unauthorized' && <p style={s.text}><a href="/login">Sign in</a>, then open the link in the email again.</p>}
      <button type="button" style={s.button} disabled={loading} onClick={join}>{loading ? 'One moment…' : 'Join the team'}</button>
    </div>
  )
}

function errorMessage(error: AuthError): string {
  switch (error) {
    case 'email-invalid': return 'That is not an email address.'
    case 'already-member': return 'They are in the team already.'
    case 'invite-for-another-email': return 'This invitation is for another email address. Sign in with that one.'
    case 'token-invalid':
    case 'token-expired': return 'This invitation was used or has expired. Ask for a new one.'
    case 'name-required': return 'Give the team a name of up to 60 characters.'
    case 'not-allowed': return 'You are not allowed to do that.'
    case 'rate-limited': return 'Too many invitations. Try again in an hour.'
    case 'unauthorized': return 'You are signed out.'
    default: return 'Something went wrong. Please try again.'
  }
}
