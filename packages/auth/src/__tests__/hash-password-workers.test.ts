import { expect, it } from 'vitest'
import { passwordTag } from '../core/generate-token'
import { hashPassword, needsRehash, rehashPassword, verifyPassword } from '../core/hash-password-workers'

it('checks passwords with scrypt, for Workers', async () => {
  const hash = await hashPassword('correct horse')
  expect(await verifyPassword(hash, 'correct horse')).toBe(true)
  expect(await verifyPassword(hash, 'correct horsf')).toBe(false)
  expect(await hashPassword('correct horse')).not.toBe(hash)
  expect(needsRehash(hash)).toBe(false)
  for (const broken of ['', '$scrypt$v=1$ln=15,r=8,p=3$', '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA']) expect(await verifyPassword(broken, '')).toBe(false)
  // sessions stay valid after a rehash, and end after a new password
  expect(passwordTag(await rehashPassword(hash, 'correct horse'))).toBe(passwordTag(hash))
  expect(passwordTag(await hashPassword('another one'))).not.toBe(passwordTag(hash))
}, 60_000)
