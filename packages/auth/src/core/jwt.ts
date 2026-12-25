// src/sedim/auth/core/jwt.ts
// Short-lived tokens (JWT, HS256) for services that cannot read the session cookie.
// The session stays the long-lived part: it hands out new tokens and can be ended at once.
// A token that is out already works until it expires, at most 15 minutes later.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export interface JwtAccessToken {
  sub: string // user id
  sid: string // session id
  iat: number // seconds, as the standard says
  exp: number
  jti: string
}

export const ACCESS_TOKEN_TTL_MS = 1000 * 60 * 15

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const sign = (message: string, secret: string) => createHmac('sha256', secret).update(message).digest('base64url')

/** The claims are signed, not encrypted: everyone who has the token can read them. */
export function createAccessToken(userId: string, sessionId: string, secret: string): { accessToken: string; expiresAt: Date } {
  const iat = Math.floor(Date.now() / 1000)
  const exp = iat + ACCESS_TOKEN_TTL_MS / 1000
  const claims: JwtAccessToken = { sub: userId, sid: sessionId, iat, exp, jti: randomBytes(16).toString('hex') }
  const message = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`
  return { accessToken: `${message}.${sign(message, secret)}`, expiresAt: new Date(exp * 1000) }
}

/** Returns null when the token is expired, changed or not a token. */
export function verifyAccessToken(raw: string, secret: string): JwtAccessToken | null {
  const [header, body, signature, more] = raw.split('.')
  if (!header || !body || !signature || more !== undefined) return null
  const [given, expected] = [Buffer.from(signature), Buffer.from(sign(`${header}.${body}`, secret))]
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as JwtAccessToken
    return claims.exp * 1000 > Date.now() ? claims : null
  } catch {
    return null
  }
}
