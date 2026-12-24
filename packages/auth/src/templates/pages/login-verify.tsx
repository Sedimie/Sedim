'use client'

import { TotpVerifyForm } from '@/sedim/auth/ui/TotpVerifyForm'

// src/app/login/verify/page.tsx - edit freely
// Second step of signing in for people who turned 2FA on. The auth API redirects here.
export default function LoginVerifyPage() {
  return (
    <main className="sedim-auth-page" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', padding: '2rem' }}>
      <div className="sedim-auth-card" style={{ width: '100%', maxWidth: '24rem', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1rem' }}>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, margin: 0 }}>Enter your code</h1>
        <TotpVerifyForm redirectTo="/dashboard" />
      </div>
    </main>
  )
}
