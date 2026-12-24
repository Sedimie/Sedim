'use client'

import { TotpSetupForm } from '@/sedim/auth/ui/TotpSetupForm'

// src/app/two-factor/page.tsx - edit freely
// Turns 2FA on and off. The link in the "confirm your email" message ends here.
export default function TwoFactorPage() {
  return (
    <main className="sedim-auth-page" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', padding: '2rem' }}>
      <div className="sedim-auth-card" style={{ width: '100%', maxWidth: '24rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, margin: 0 }}>Two-factor authentication</h1>
        <TotpSetupForm />
      </div>
    </main>
  )
}
