// src/sedim/payments/plans.ts
// What people can buy. This is the only file here you need to change. Recipes are in AGENTS.md.

import type { Plans } from './access.js'

export const plans = {
  // make the prices in Stripe (test mode), and put their ids here. What they cost is read from there
  pro: { label: 'Pro', includes: ['Everything in Free', 'And more'], prices: { month: 'price_...', year: 'price_...' } },
} satisfies Plans

/** How long people keep their plan after a payment failed. */
export const graceDays = 7
