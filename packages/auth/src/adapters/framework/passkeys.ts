// src/sedim/auth/adapters/framework/passkeys.ts
// Sign in with a fingerprint, face or security key. A passkey checks the person too, so it needs no 2FA code.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { createRateLimiter } from '../../core/rate-limit.js'
import type { User } from '../types.js'
import { type AccountReply, done, refuse } from './account.js'
import type { ResolvedAuthConfig } from './framework-config.js'
import { startSession } from './operations.js'

const CHALLENGE_MS = 1000 * 60 * 5
const MAX_PASSKEYS = 20
const once = createRateLimiter({ maxAttempts: 1, windowMs: CHALLENGE_MS })

const sign = (payload: string, secret: string) => createHmac('sha256', secret).update(`passkey:${payload}`).digest('base64url')

/** The challenge carries its own proof, so nothing has to be stored. `purpose` is a user id, or "login". */
function newChallenge(purpose: string, secret: string): string {
  const payload = `${Date.now() + CHALLENGE_MS}.${randomBytes(16).toString('base64url')}`
  return `${payload}.${sign(`${purpose}.${payload}`, secret)}`
}

/** Accepts each challenge once. `challenge` is base64url, as the browser returns it. */
async function isOurs(challenge: string, purpose: string, secret: string): Promise<boolean> {
  const [expires, random, signature] = Buffer.from(challenge, 'base64url').toString().split('.')
  if (!expires || !random || !signature || !(Number(expires) > Date.now())) return false
  const [given, expected] = [Buffer.from(signature), Buffer.from(sign(`${purpose}.${expires}.${random}`, secret))]
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false
  return once.take(`challenge:${random}`)
}

// the browser only answers for the address the page really has
const site = (rc: ResolvedAuthConfig) => ({ origin: new URL(rc.appUrl).origin, rpID: new URL(rc.appUrl).hostname })

/** Everything malformed ends here, because the library throws for it. */
const orNull = <T>(work: Promise<T>): Promise<T | null> => work.catch(() => null)

export async function handlePasskeys(rc: ResolvedAuthConfig, route: string, user: User, body: Record<string, unknown>): Promise<AccountReply> {
  const { origin, rpID } = site(rc)
  const existing = await rc.db.listPasskeys(user.id)

  if (route === 'passkeys/options') {
    if (existing.length >= MAX_PASSKEYS) return refuse(409, 'too-many-passkeys')
    const options = await generateRegistrationOptions({
      rpName: rpID,
      rpID,
      userName: user.email,
      userID: new Uint8Array(Buffer.from(user.id)),
      challenge: new Uint8Array(Buffer.from(newChallenge(user.id, rc.secret))),
      excludeCredentials: existing.map(({ id }) => ({ id })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    })
    return { status: 200, body: { options } }
  }

  if (route === 'passkeys/add') {
    const result = await orNull(
      verifyRegistrationResponse({
        response: body['response'] as RegistrationResponseJSON,
        expectedChallenge: challenge => isOurs(challenge, user.id, rc.secret),
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      }),
    )
    if (!result?.verified) return refuse(400, 'passkey-invalid')
    const { id, publicKey, counter } = result.registrationInfo.credential
    if (await rc.db.findPasskey(id)) return refuse(409, 'passkey-exists')
    const name = typeof body['name'] === 'string' ? body['name'].trim().slice(0, 60) : ''
    const createdAt = new Date()
    await rc.db.createPasskey({ id, userId: user.id, publicKey: Buffer.from(publicKey).toString('base64url'), counter, name: name || 'Passkey', createdAt })
    return { status: 201, body: { passkey: { id, name: name || 'Passkey', createdAt } } }
  }

  const { id } = body
  if (!existing.some(p => p.id === id)) return refuse(404, 'passkey-not-found')
  await rc.db.deletePasskey(id as string)
  return done
}

/** The browser shows the passkeys it has for this site, so nobody has to type an email address. */
export async function passkeyLoginOptions(rc: ResolvedAuthConfig): Promise<AccountReply> {
  const challenge = new Uint8Array(Buffer.from(newChallenge('login', rc.secret)))
  const options = await generateAuthenticationOptions({ rpID: site(rc).rpID, userVerification: 'required', challenge })
  return { status: 200, body: { options } }
}

export async function loginWithPasskey(rc: ResolvedAuthConfig, body: Record<string, unknown>): Promise<AccountReply> {
  const response = body['response'] as AuthenticationResponseJSON | undefined
  const passkey = typeof response?.id === 'string' ? await rc.db.findPasskey(response.id) : null
  const { origin, rpID } = site(rc)
  const result =
    passkey &&
    (await orNull(
      verifyAuthenticationResponse({
        response: response!,
        expectedChallenge: challenge => isOurs(challenge, 'login', rc.secret),
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: { id: passkey.id, publicKey: new Uint8Array(Buffer.from(passkey.publicKey, 'base64url')), counter: passkey.counter },
      }),
    ))
  const user = result?.verified ? await rc.db.findUserById(passkey!.userId) : null
  if (!user) return refuse(401, 'passkey-invalid')
  await rc.db.setPasskeyCounter(passkey!.id, result!.authenticationInfo.newCounter)
  const { token, session } = await startSession(rc.db, user)
  const { passwordHash: _, ...safe } = user
  return { status: 200, body: { user: safe }, session: { token, expiresAt: session.expiresAt } }
}
