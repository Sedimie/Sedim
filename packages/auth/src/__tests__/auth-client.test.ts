import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => vi.unstubAllGlobals())

it('gets a CSRF token by itself, and a new one when the old one expired', async () => {
  let current = ''
  let issued = 0
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf-token')) return Response.json({ token: (current = `t${++issued}`) })
    const sent = (init?.headers as Record<string, string>)['x-csrf-token']
    return sent === current ? Response.json({ user: { id: '1' } }) : Response.json({ error: 'csrf-invalid' }, { status: 403 })
  })
  const { login } = await import('../ui/auth-client.js')
  expect(await login('a@example.com', 'pw')).toMatchObject({ ok: true })
  current = 'replaced by another tab'
  expect(await login('a@example.com', 'pw')).toMatchObject({ ok: true })
  expect(issued).toBe(2)
})
