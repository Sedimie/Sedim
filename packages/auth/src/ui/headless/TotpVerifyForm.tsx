'use client'

import { useState, type FormEvent } from 'react'
import { verifyTotp, verifyBackupCode } from './auth-client'
import type { AuthError } from './auth-client'

export interface TotpVerifyFormProps {
  onSuccess?: (user: { id: string; email: string }) => void
  onError?: (error: AuthError) => void
  redirectTo?: string
}

export function TotpVerifyForm({ onSuccess, onError, redirectTo }: TotpVerifyFormProps) {
  const [code, setCode] = useState('')
  const [useBackup, setUseBackup] = useState(false)
  const [error, setError] = useState<AuthError | null>(null)
  const [loading, setLoading] = useState(false)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setLoading(true)

    const result = useBackup
      ? await verifyBackupCode(code)
      : await verifyTotp(code)

    setLoading(false)

    if (!result.ok) {
      setError(result.error)
      onError?.(result.error)
      return
    }

    if (redirectTo) {
      window.location.href = redirectTo
    } else {
      onSuccess?.(result.data.user)
    }
  }

  return (
    <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '1rem', width: '100%', maxWidth: '24rem' }}>
      <p style={{ fontSize: '0.875rem', color: '#4b5563', margin: 0 }}>
        {useBackup
          ? 'Enter one of your backup codes.'
          : 'Enter the 6-digit code from your authenticator app.'}
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.375rem' }}>
        <label htmlFor="totp-code" style={{ fontSize: '0.875rem', fontWeight: 500 }}>
          {useBackup ? 'Backup code' : 'Authenticator code'}
        </label>
        <input
          id="totp-code"
          type="text"
          value={code}
          onChange={e => setCode(e.target.value.replace(/\s/g, ''))}
          required
          autoComplete="one-time-code"
          inputMode={useBackup ? 'text' : 'numeric'}
          maxLength={useBackup ? 9 : 6}
          disabled={loading}
          style={{ borderRadius: 6, border: '1px solid #d1d5db', padding: '0.5rem 0.75rem', fontSize: '1.125rem', fontFamily: 'monospace', width: '100%', boxSizing: 'border-box' }}
        />
      </div>
      {error && (
        <p role="alert" style={{ fontSize: '0.875rem', color: '#dc2626', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 6, padding: '0.5rem 0.75rem', margin: 0 }}>
          {errorMessage(error)}
        </p>
      )}
      <button type="submit" disabled={loading || code.length < (useBackup ? 9 : 6)}
        style={{ borderRadius: 6, background: '#111827', color: '#fff', border: 'none', padding: '0.5rem 1rem', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer', width: '100%', opacity: loading || code.length < (useBackup ? 9 : 6) ? 0.5 : 1 }}>
        {loading ? 'Verifying…' : 'Verify'}
      </button>
      <button
        type="button"
        onClick={() => { setUseBackup(b => !b); setCode(''); setError(null) }}
        style={{ background: 'none', border: 'none', color: '#4b5563', fontSize: '0.875rem', textDecoration: 'underline', cursor: 'pointer' }}
      >
        {useBackup ? 'Use authenticator app instead' : 'Use a backup code instead'}
      </button>
    </form>
  )
}

function errorMessage(error: AuthError): string {
  switch (error) {
    case 'totp-invalid':
    case 'backup-code-invalid': return 'Invalid code. Please try again.'
    case 'rate-limited': return 'Too many attempts. Try again in 5 minutes.'
    case 'invalid request': return 'This sign-in has expired. Please log in again.'
    default: return 'Something went wrong.'
  }
}
