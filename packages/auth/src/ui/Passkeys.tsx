'use client'

import { useEffect, useState, type FormEvent } from 'react'
import { addPasskey, listPasskeys, loginWithPasskey, removePasskey } from './auth-client'
import type { AuthError, AuthResult, PasskeyInfo } from './auth-client'
import { s } from './form-styles'

/** For the login page. The browser shows the passkeys it has for this site. */
export function PasskeyButton({ redirectTo = '/', onSuccess }: { redirectTo?: string; onSuccess?: () => void }) {
  const [error, setError] = useState<AuthError | null>(null)
  const [loading, setLoading] = useState(false)

  async function signIn() {
    setError(null)
    setLoading(true)
    const result = await loginWithPasskey()
    setLoading(false)
    if (!result.ok) return setError(result.error)
    if (onSuccess) onSuccess()
    else window.location.href = redirectTo
  }

  return (
    <div style={s.stack}>
      <button type="button" style={{ ...s.quiet, padding: '0.625rem 1rem', width: '100%' }} disabled={loading} onClick={signIn}>
        {loading ? 'One moment…' : 'Sign in with a passkey'}
      </button>
      {error && <p role="alert" style={s.error}>{errorMessage(error)}</p>}
    </div>
  )
}

/** Adds and removes passkeys. For signed-in users. */
export function PasskeyList() {
  const [passkeys, setPasskeys] = useState<PasskeyInfo[] | null>(null)
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [error, setError] = useState<AuthError | null>(null)
  const [loading, setLoading] = useState(false)

  async function load() {
    const result = await listPasskeys()
    if (result.ok) setPasskeys(result.data.passkeys)
    else setError(result.error)
  }
  useEffect(() => { void load() }, [])

  async function run(action: () => Promise<AuthResult<unknown>>) {
    setError(null)
    setLoading(true)
    const result = await action()
    if (result.ok) {
      setPassword('')
      setName('')
      await load()
    } else setError(result.error)
    setLoading(false)
  }

  function add(e: FormEvent) {
    e.preventDefault()
    void run(() => addPasskey(name, password))
  }

  return (
    <form onSubmit={add} style={s.stack}>
      <p style={s.text}>Sign in with your fingerprint, face or a security key instead of a password.</p>
      {passkeys && passkeys.length > 0 && (
        <ul style={s.list}>
          {passkeys.map(p => (
            <li key={p.id} style={s.row}>
              <span>{p.name}, added {new Date(p.createdAt).toLocaleDateString()}</span>
              <button type="button" style={s.quiet} disabled={loading} aria-label={`Remove ${p.name}`} onClick={() => run(() => removePasskey(p.id, password))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <label style={s.label}>
        Name of this device
        <input value={name} onChange={e => setName(e.target.value)} maxLength={60} placeholder="My laptop" disabled={loading} style={s.input} />
      </label>
      <label style={s.label}>
        Your password, if you have one
        <input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" disabled={loading} style={s.input} />
      </label>
      {error && <p role="alert" style={s.error}>{errorMessage(error)}</p>}
      <button type="submit" style={s.button} disabled={loading}>{loading ? 'One moment…' : 'Add a passkey'}</button>
    </form>
  )
}

function errorMessage(error: AuthError): string {
  switch (error) {
    case 'passkey-cancelled': return 'The browser did not finish. Try again, or use another way to sign in.'
    case 'passkey-invalid': return 'That passkey does not work here. Use another way to sign in.'
    case 'passkey-exists': return 'This device already has a passkey for your account.'
    case 'password required': return 'Enter your password.'
    case 'password-wrong': return 'That password is not right.'
    case 'sign-in-again': return 'Sign out and in again first, then come back.'
    case 'rate-limited': return 'Too many attempts. Try again in a few minutes.'
    case 'unauthorized': return 'Sign in first.'
    default: return 'Something went wrong. Please try again.'
  }
}
