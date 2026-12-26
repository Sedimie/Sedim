// src/sedim/payments/access.ts
// Decides what somebody has paid for. No database and no network: a row goes in, a plan comes out.

import type { PaymentCustomer } from './types.js'

export interface Plan {
  label: string
  /** Shown as a list on the page with the plans. */
  includes?: string[]
  /** The ids of the prices in Stripe. Several plans must not share one. */
  prices: { month?: string; year?: string }
}
export type Plans = Record<string, Plan> & { free?: never }
export interface AccessRules {
  plans: Plans
  /** How long people keep their plan after a payment failed. */
  graceDays: number
}

const MINUTE = 60_000
const DAY = 86_400_000
/** A renewal can reach us late, or Stripe can be away. */
const LATE_DAYS = 3

export const planOfPrice = (plans: Plans, priceId: string): string | null =>
  Object.keys(plans).find(name => Object.values(plans[name]!.prices).includes(priceId)) ?? null

/** Everything that is not clearly paid is `free`, also what we do not know. */
export function planAt(row: PaymentCustomer | null, now: Date, { plans, graceDays }: AccessRules): string {
  if (!row?.priceId || !row.periodEnd) return 'free'
  const isBefore = (date: Date, days: number) => now.getTime() < date.getTime() + days * DAY
  if (row.cancelAt && !isBefore(row.cancelAt, 0)) return 'free'
  if (!isBefore(row.periodEnd, LATE_DAYS)) return 'free'

  const isPaid = row.status === 'active' || row.status === 'trialing'
  const isInGrace = row.status === 'past_due' && row.pastDueSince !== null && isBefore(row.pastDueSince, graceDays)
  return isPaid || isInGrace ? (planOfPrice(plans, row.priceId) ?? 'free') : 'free'
}

/** Whether something must have happened that we did not hear of, so Stripe should be asked. At most once a minute. */
export function needsCheck(row: PaymentCustomer, now: Date): boolean {
  if (now.getTime() - row.checkedAt.getTime() < MINUTE) return false
  if (row.checkoutId) return true
  if (!row.subscriptionId) return false
  const isSettled = row.status === 'active' || row.status === 'trialing'
  return !isSettled || [row.periodEnd, row.cancelAt].some(date => date !== null && date <= now)
}
