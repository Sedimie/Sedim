import { Teams } from '@/sedim/auth/ui/Teams'

// src/app/teams/page.tsx - edit freely
export default function TeamsPage() {
  return (
    <main className="sedim-auth-page" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', padding: '2rem' }}>
      <div className="sedim-auth-card" style={{ width: '100%', maxWidth: '32rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, margin: 0 }}>Teams</h1>
        <Teams />
      </div>
    </main>
  )
}
