// src/sedim/payments/sync.ts
// Copies the state of one person from Stripe into the database. Everything that changes a plan goes through here.

import { planOfPrice, type Plans } from './access.js'
import { isMissing, type Stripe } from './stripe.js'
import type { PaymentCustomer, PaymentsDb } from './types.js'

const TRIES = 10

export interface SyncConfig {
  db: PaymentsDb
  stripe: () => Stripe
  plans: Plans
  /** Can run several times for the same failed payment. `key` stays the same then. */
  onPaymentFailed?: ((userId: string, key: string) => Promise<unknown>) | undefined
}

/** Returns the new row, or null if this person never paid. */
export type Sync = (userId: string) => Promise<PaymentCustomer | null>

export function createSync({ db, stripe, plans, onPaymentFailed }: SyncConfig): Sync {
  async function isCheckoutOpen(id: string): Promise<boolean> {
    try {
      return (await stripe().checkout.sessions.retrieve(id)).status === 'open'
    } catch (err) {
      if (isMissing(err)) return false
      throw err
    }
  }

  /** The subscriptions that are not over. */
  async function running(customer: string): Promise<Stripe.Subscription[]> {
    try {
      return (await stripe().subscriptions.list({ customer, limit: 100 })).data.filter(s => s.status !== 'canceled' && s.status !== 'incomplete_expired')
    } catch (err) {
      // a customer who was deleted in Stripe has none. One that never existed there means a wrong key, and that throws again
      if (isMissing(err) && (await stripe().customers.retrieve(customer)).deleted) return []
      throw err
    }
  }

  async function ask(row: PaymentCustomer) {
    const checkedAt = new Date()
    // the checkout first: once it is no longer open, its subscription is in the list
    const checkoutId = row.checkoutId && (await isCheckoutOpen(row.checkoutId)) ? row.checkoutId : null
    const found = (await running(row.customerId)).map(subscription => {
      const items = subscription.items.data
      const item = items.find(i => planOfPrice(plans, i.price.id)) ?? items[0]
      const isKnown = item !== undefined && planOfPrice(plans, item.price.id) !== null
      const rank = { active: 0, trialing: 0, past_due: 1 }[subscription.status as string] ?? 2
      return { subscription, item, rank: rank + (isKnown ? 0 : 10) }
    })
    found.sort((a, b) => a.rank - b.rank || b.subscription.created - a.subscription.created)
    if (found.length > 1) console.error(`[sedim/payments] ${row.customerId} has ${found.length} subscriptions and pays for each. Cancel all but one in Stripe.`)

    const [best] = found
    if (!best) return { checkedAt, checkoutId, subscriptionId: null, priceId: null, status: null, periodEnd: null, cancelAt: null, pastDueSince: null }
    const { subscription, item } = best
    if (item && !planOfPrice(plans, item.price.id)) console.error(`[sedim/payments] ${row.customerId} pays for ${item.price.id}, which is not in plans.ts`)
    const periodEnd = item ? new Date(item.current_period_end * 1000) : null
    const wasPastDue = row.subscriptionId === subscription.id && row.status === 'past_due'
    return {
      checkedAt,
      checkoutId,
      subscriptionId: subscription.id,
      priceId: item?.price.id ?? null,
      status: subscription.status as string,
      periodEnd,
      cancelAt: subscription.cancel_at ? new Date(subscription.cancel_at * 1000) : subscription.cancel_at_period_end ? periodEnd : null,
      pastDueSince: subscription.status !== 'past_due' ? null : wasPastDue ? row.pastDueSince : checkedAt,
    }
  }

  async function run(userId: string): Promise<PaymentCustomer | null> {
    for (let i = 0; i < TRIES; i++) {
      const row = await db.find(userId)
      if (!row) return null
      const change = await ask(row)
      // refused if somebody else wrote meanwhile: what they saw can be newer than what we saw
      if (await db.update(userId, row.version, change)) {
        const { status, subscriptionId, pastDueSince } = change
        // a message that fails comes again, because a failed payment is checked again and again
        if (status === 'past_due') await onPaymentFailed?.(userId, `${subscriptionId}:${pastDueSince?.getTime()}`).catch(err => console.error('[sedim/payments]', err))
        return { ...row, ...change, version: row.version + 1 }
      }
      await new Promise(resolve => setTimeout(resolve, Math.random() * 50 * (i + 1)))
    }
    throw new Error(`The payments of ${userId} changed too often at once`)
  }

  // One purchase sends about ten events at once. Those that wait can share one question to Stripe,
  // but not one that was asked before they came
  const asking = new Map<string, Promise<unknown>>()
  const waiting = new Map<string, Promise<PaymentCustomer | null>>()
  return userId => {
    const shared = waiting.get(userId)
    if (shared) return shared
    const next = (async () => {
      await asking.get(userId)?.catch(() => {})
      waiting.delete(userId)
      const mine = run(userId)
      asking.set(userId, mine)
      try {
        return await mine
      } finally {
        if (asking.get(userId) === mine) asking.delete(userId)
      }
    })()
    waiting.set(userId, next)
    return next
  }
}
