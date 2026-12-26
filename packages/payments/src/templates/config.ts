// src/sedim/payments/config.ts
// Connects payments to Stripe, your users and your database. What people can buy is in plans.ts.

// #if sedim-auth
import { resolveConfig } from '../auth/adapters/framework/framework-config.js'
import { validateRequest } from '../auth/adapters/framework/operations.js'
import { authConfig } from '../auth/config.js'
// #endif
// #if own-users
import { paymentUsers } from '../payment-users.js'
// #endif
import { paymentsDb } from '../payments-adapter.js'
import { createPaymentsHandler } from './handler.js'
import { paymentLinks } from './links.js'
import { graceDays, plans } from './plans.js'
import { createPayments } from './service.js'
import { connectStripe } from './stripe.js'
// #if sedim-auth

const auth = resolveConfig(authConfig)

function readCookie(request: Request, name: string): string | null {
  const pair = request.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find(part => part.startsWith(`${name}=`))
  return pair ? decodeURIComponent(pair.slice(name.length + 1)) : null
}
// #endif

/** Must be the path where the routes are mounted. */
const basePath = '{{API_BASE_PATH}}'
const appUrl = (process.env['APP_URL'] || 'http://localhost:3000').replace(/\/$/, '')

export const payments = createPayments({
  db: paymentsDb,
  // tests bring a Stripe of their own
  stripe: connectStripe(process.env['STRIPE_SECRET_KEY'], process.env['SEDIM_TEST_OUTBOX'] ? process.env['STRIPE_TEST_SERVER'] : undefined),
  webhookSecret: process.env['STRIPE_WEBHOOK_SECRET'],
  returnUrl: `${appUrl}${basePath}/return`,
  plans,
  graceDays,
  ...paymentLinks,
})

export const paymentsHandler = createPaymentsHandler({
  payments,
  basePath,
  /** Your page with <Billing />. It can be on another domain than the API. */
  billingPage: process.env['BILLING_PAGE_URL'] || `${appUrl}/billing`,
  // #if sedim-auth
  getUser: async request => (await validateRequest(auth.db, readCookie(request, auth.cookieName)))?.user ?? null,
  // #endif
  // #if own-users
  getUser: paymentUsers.getUser,
  // #endif
})
