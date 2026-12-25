import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { jwtVerify } from 'jose'
import { ACCESS_TOKEN_TTL_MS, createAccessToken, verifyAccessToken } from '../core/jwt'

const base64urlEncode = (text: string) => Buffer.from(text).toString('base64url')
const hmacSign = (text: string, secret: string) => createHmac('sha256', secret).update(text).digest('base64url')

afterEach(() => void vi.useRealTimers())

const SECRET = 'test-secret-at-least-32-chars-long-for-hmac'

const create = (user: string, session: string, secret: string) => createAccessToken(user, session, secret).accessToken

describe('jwt', () => {
  it('other libraries accept it, and see the same end', async () => {
    const { accessToken, expiresAt } = createAccessToken('u', 's', SECRET)
    const { payload } = await jwtVerify(accessToken, new TextEncoder().encode(SECRET))
    expect(payload.exp! * 1000).toBe(expiresAt.getTime())
    expect(expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(ACCESS_TOKEN_TTL_MS)
  })

  describe('createAccessToken', () => {
    it('produces a 3-part JWT', () => {
      const token = create('user-1', 'session-1', SECRET)
      expect(token.split('.')).toHaveLength(3)
    })

    it('encodes userId and sessionId in payload', () => {
      const token = create('user-abc', 'session-xyz', SECRET)
      const decoded = verifyAccessToken(token, SECRET)
      expect(decoded?.sub).toBe('user-abc')
      expect(decoded?.sid).toBe('session-xyz')
    })

    it('sets iat and exp correctly (exp = iat + 15 min)', () => {
      const token = create('u', 's', SECRET)
      const decoded = verifyAccessToken(token, SECRET)!
      expect((decoded.exp - decoded.iat) * 1000).toBe(ACCESS_TOKEN_TTL_MS)
    })

    it('unique jti per token', () => {
      const t1 = create('u', 's', SECRET)
      const t2 = create('u', 's', SECRET)
      const d1 = verifyAccessToken(t1, SECRET)!
      const d2 = verifyAccessToken(t2, SECRET)!
      expect(d1.jti).not.toBe(d2.jti)
    })
  })

  describe('verifyAccessToken', () => {
    it('returns null once the token has expired', () => {
      vi.useFakeTimers()
      const token = create('u', 's', SECRET)
      expect(verifyAccessToken(token, SECRET)).not.toBeNull()
      vi.advanceTimersByTime(ACCESS_TOKEN_TTL_MS + 1)
      expect(verifyAccessToken(token, SECRET)).toBeNull()
    })

    it('returns null for tampered signature', () => {
      const token = create('u', 's', SECRET)
      const parts = token.split('.')
      const tampered = parts[0] + '.' + parts[1] + '.' + parts[2]!.slice(0, -5) + 'xxxxx'
      expect(verifyAccessToken(tampered, SECRET)).toBeNull()
    })

    it('returns null for wrong secret', () => {
      const token = create('u', 's', SECRET)
      expect(verifyAccessToken(token, 'wrong-secret-32-chars-minimum!!')).toBeNull()
    })

    it('returns null for malformed token', () => {
      expect(verifyAccessToken('not.a.jwt', SECRET)).toBeNull()
      expect(verifyAccessToken('only.two', SECRET)).toBeNull()
      expect(verifyAccessToken('', SECRET)).toBeNull()
    })

    it('returns null for non-JSON body', () => {
      const header = base64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
      const body = base64urlEncode('not-json')
      const sig = hmacSign(`${header}.${body}`, SECRET)
      expect(verifyAccessToken(`${header}.${body}.${sig}`, SECRET)).toBeNull()
    })
  })
})
