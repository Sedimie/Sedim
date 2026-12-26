// src/sedim/payments/stripe.ts
// The connection to Stripe. It only takes test keys, so no real money can move.

import Stripe from 'stripe'

export type { Stripe }

/** Null without a key, so an app can be built before it has one. */
export function connectStripe(key: string | undefined, testServer?: string): Stripe | null {
  if (!key) return null
  // rkcs_ is the key of a sandbox that nobody has claimed yet
  if (!/^(sk|rk|rkcs)_test_/.test(key)) throw new Error('Payments only work with a test key of Stripe. STRIPE_SECRET_KEY has to start with sk_test_ or rk_test_')
  const server = testServer ? new URL(testServer) : null
  return new Stripe(key, {
    timeout: 8000,
    maxNetworkRetries: 1,
    ...(server && { host: server.hostname, port: server.port, protocol: 'http' }),
  })
}

/** Stripe never had this customer. The key is one of another account, or the test data was removed. */
export class UnknownCustomer extends Error {}

/** Stripe does not know it. `param` says what: a customer, a price, or something else. */
export const isMissing = (err: unknown, param?: string): boolean =>
  err instanceof Stripe.errors.StripeInvalidRequestError && err.code === 'resource_missing' && (param === undefined || err.param === param)
