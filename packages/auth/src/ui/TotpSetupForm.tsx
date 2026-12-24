'use client'

import { useState, type FormEvent } from 'react'
import QRCode from 'qrcode'
import { disableTotp, enableTotp, requestEmailVerification, setupTotp } from './auth-client'
import type { AuthError } from './auth-client'

type Step =
  | { name: 'start' }
  | { name: 'confirm-email'; sent: boolean }
  | { name: 'scan'; setupToken: string; secret: string; qr: string }
  | { name: 'codes'; backupCodes: string[] }
  | { name: 'on' }

// Uses the theme's colors when there is a theme, and plain ones when there is not.
const s = {
  stack: { display: 'flex', flexDirection: 'column' as const, gap: '1rem', width: '100%' },
  text: { fontSize: '0.875rem', lineHeight: 1.5, margin: 0, color: 'var(--auth-muted, #4b5563)' },
  label: { fontSize: '0.875rem', fontWeight: 500, color: 'var(--auth-fg, #111827)' },
  input: { borderRadius: 'var(--auth-radius, 6px)', border: '1px solid var(--auth-border, #d1d5db)', background: 'var(--auth-input-bg, #fff)', color: 'var(--auth-fg, #111827)', padding: '0.5rem 0.75rem', fontSize: '1.125rem', fontFamily: 'monospace', width: '100%', boxSizing: 'border-box' as const },
  button: { borderRadius: 'var(--auth-radius, 6px)', background: 'var(--auth-btn-bg, #111827)', color: 'var(--auth-btn-fg, #fff)', border: 'none', padding: '0.625rem 1rem', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer', width: '100%' },
  error: { fontSize: '0.875rem', margin: 0, color: 'var(--auth-error-fg, #b91c1c)' },
  code: { fontFamily: 'monospace', fontSize: '0.9375rem', color: 'var(--auth-fg, #111827)', overflowWrap: 'anywhere' as const },
}

/** Turns 2FA on (scan, first code, backup codes) and off again. For signed-in users. */
export function TotpSetupForm({ onEnabled }: { onEnabled?: () => void }) {
  const [step, setStep] = useState<Step>({ name: 'start' })
  const [code, setCode] = useState('')
  const [error, setError] = useState<AuthError | null>(null)
  const [loading, setLoading] = useState(false)

  async function run(action: () => Promise<AuthError | null>) {
    setError(null)
    setLoading(true)
    setError(await action())
    setLoading(false)
  }

  const start = () => run(async () => {
    const result = await setupTotp()
    if (result.ok) {
      const { setupToken, secret, uri } = result.data
      // drawn here, so the secret never goes to a QR code service
      setStep({ name: 'scan', setupToken, secret, qr: await QRCode.toDataURL(uri, { width: 200 }) })
      return null
    }
    if (result.error === 'totp-already-enabled') { setStep({ name: 'on' }); return null }
    if (result.error === 'email-unverified') { setStep({ name: 'confirm-email', sent: false }); return null }
    return result.error
  })

  const sendEmail = () => run(async () => {
    const result = await requestEmailVerification()
    if (!result.ok) return result.error
    setStep({ name: 'confirm-email', sent: true })
    return null
  })

  function submitCode(e: FormEvent) {
    e.preventDefault()
    void run(async () => {
      if (step.name === 'scan') {
        const result = await enableTotp(step.setupToken, code)
        if (!result.ok) return result.error
        setStep({ name: 'codes', backupCodes: result.data.backupCodes })
        onEnabled?.()
      } else {
        const result = await disableTotp(code)
        if (!result.ok) return result.error
        setStep({ name: 'start' })
      }
      setCode('')
      return null
    })
  }

  const alert = error && <p role="alert" style={s.error}>{errorMessage(error)}</p>
  const codeInput = (label: string) => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.375rem' }}>
      <label htmlFor="totp-setup-code" style={s.label}>{label}</label>
      <input id="totp-setup-code" value={code} onChange={e => setCode(e.target.value.replace(/\s/g, ''))}
        required autoComplete="one-time-code" maxLength={9} disabled={loading} style={s.input} />
    </div>
  )

  if (step.name === 'codes') {
    return (
      <div style={s.stack}>
        <p role="status" style={s.text}>
          Two-factor authentication is on. Save these backup codes now, because they are not shown again.
          Each one signs you in once if you lose your phone.
        </p>
        <ul style={{ ...s.code, columns: 2, listStyle: 'none', padding: 0, margin: 0, lineHeight: 1.8 }}>
          {step.backupCodes.map(c => <li key={c}>{c}</li>)}
        </ul>
        <button type="button" style={s.button} onClick={() => setStep({ name: 'on' })}>I saved them</button>
      </div>
    )
  }

  if (step.name === 'confirm-email') {
    return (
      <div style={s.stack}>
        <p role="status" style={s.text}>
          {step.sent
            ? 'Check your inbox and open the link in this browser.'
            : 'Confirm your email address first. It is how you get back in if you lose access.'}
        </p>
        {alert}
        <button type="button" style={s.button} disabled={loading} onClick={sendEmail}>
          {step.sent ? 'Send it again' : 'Send the link'}
        </button>
      </div>
    )
  }

  if (step.name === 'start') {
    return (
      <div style={s.stack}>
        <p style={s.text}>Ask for a code from your phone each time you sign in.</p>
        {alert}
        <button type="button" style={s.button} disabled={loading} onClick={start}>
          {loading ? 'One moment…' : 'Set up or change'}
        </button>
      </div>
    )
  }

  return (
    <form onSubmit={submitCode} style={s.stack}>
      {step.name === 'scan' ? (
        <>
          <p style={s.text}>Scan this with your authenticator app, then enter the 6-digit code it shows.</p>
          <img src={step.qr} alt="QR code for your authenticator app" width={200} height={200} style={{ alignSelf: 'center', borderRadius: 6 }} />
          <p style={s.text}>Can&apos;t scan? Enter this key: <span style={s.code}>{step.secret}</span></p>
          {codeInput('Authenticator code')}
        </>
      ) : (
        <>
          <p style={s.text}>Two-factor authentication is on. To turn it off, enter a code from your app or a backup code.</p>
          {codeInput('Code')}
        </>
      )}
      {alert}
      <button type="submit" style={s.button} disabled={loading || code.length < 6}>
        {step.name === 'scan' ? 'Turn on' : 'Turn off'}
      </button>
    </form>
  )
}

function errorMessage(error: AuthError): string {
  switch (error) {
    case 'totp-invalid':
    case 'backup-code-invalid': return 'That code is not right. Wait for the next one and try again.'
    case 'token-expired': return 'This took too long. Reload the page and scan again.'
    case 'rate-limited': return 'Too many attempts. Try again in a few minutes.'
    case 'unauthorized': return 'Sign in first.'
    default: return 'Something went wrong. Please try again.'
  }
}
