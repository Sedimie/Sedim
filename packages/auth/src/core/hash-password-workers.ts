import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

// Cloudflare Workers cannot run argon2, so this is scrypt, with parameters OWASP recommends (32 MB fit into a Worker).
// One hash takes far more than the 10 ms of CPU time of the free plan, so passwords need the paid one.
const LOG_N = 15
const PARAMS = `ln=${LOG_N},r=8,p=3`
const PREFIX = `$scrypt$v=1$${PARAMS}$`

function hashWith(password: string, salt: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 32, { N: 2 ** LOG_N, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(`${PREFIX}${salt.toString('base64')}$${key.toString('base64')}`),
    )
  })
}

const saltOf = (hash: string) => Buffer.from(hash.split('$')[4] ?? '', 'base64')

/** Hashes a plaintext password. The output includes salt and params — store it directly. */
export async function hashPassword(password: string): Promise<string> {
  return hashWith(password, randomBytes(16))
}

/** The same password with today's parameters. The salt stays, because sessions belong to it (see passwordTag). */
export async function rehashPassword(oldHash: string, password: string): Promise<string> {
  return hashWith(password, saltOf(oldHash))
}

/** Verifies a plaintext password against a stored hash. Constant-time safe. */
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  if (!hash.startsWith(PREFIX)) return false
  const actual = Buffer.from(await hashWith(password, saltOf(hash)))
  const expected = Buffer.from(hash)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * Returns true if a hash should be upgraded. If you change the parameters, let verifyPassword
 * read the old ones from the hash first, or nobody can sign in any more.
 */
export function needsRehash(hash: string): boolean {
  return !hash.startsWith(PREFIX)
}
