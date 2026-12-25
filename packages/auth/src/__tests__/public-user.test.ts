import { expect, it } from 'vitest'
import { publicUser } from '../adapters/framework/operations'

it('sends no private columns of a users table that was there before', () => {
  const user = { id: '1', email: 'a@b.io', emailVerified: true, passwordHash: 'x', failedLoginAttempts: 0, lockedAt: null, createdAt: new Date(0), role: 'user', password: 'old hash', stripeId: 'cus_1' }
  expect(Object.keys(publicUser(user)).sort()).toEqual(['createdAt', 'email', 'emailVerified', 'failedLoginAttempts', 'id', 'lockedAt', 'role'])
})
