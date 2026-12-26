// src/sedim/payments/sync.ts
// Copies the state of one person from Stripe into the database. Everything that changes a plan goes through here.

import { planOfPrice, type Plans } from './access.js'
import { isMissing, type Stripe, UnknownCustomer } from './stripe.js'
import type { PaymentCustomer, PaymentsDb } from './types.js'

const TRIES = 10

export interface SyncConfig {
  db: PaymentsDb
  stripe: () => Stripe
  plans: Plans
  /** Runs once for each time that payments begin to fail, and again if it throws. */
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
      if (!isMissing(err)) throw err
      const found = await stripe().customers.retrieve(customer).catch(cause => {
        throw isMissing(cause) ? new UnknownCustomer(`Stripe does not know ${customer}. Is STRIPE_SECRET_KEY from another account?`, { cause }) : cause
      })
      // who was deleted in Stripe has no subscriptions
      if (found.deleted) return []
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
    if (!best) return { checkedAt, checkoutId, subscriptionId: null, priceId: null, status: null, periodEnd: null, cancelAt: null, pastDueSince: null, tellAfter: null }
    const { subscription, item } = best
    if (item && !planOfPrice(plans, item.price.id)) console.error(`[sedim/payments] ${row.customerId} pays for ${item.price.id}, which is not in plans.ts`)
    const periodEnd = item ? new Date(item.current_period_end * 1000) : null
    const isPastDue = subscription.status === 'past_due'
    const wasPastDue = isPastDue && row.subscriptionId === subscription.id && row.status === 'past_due'
    return {
      checkedAt,
      checkoutId,
      subscriptionId: subscription.id,
      priceId: item?.price.id ?? null,
      status: subscription.status as string,
      periodEnd,
      cancelAt: subscription.cancel_at ? new Date(subscription.cancel_at * 1000) : subscription.cancel_at_period_end ? periodEnd : null,
      pastDueSince: wasPastDue ? row.pastDueSince : isPastDue ? checkedAt : null,
      tellAfter: wasPastDue ? row.tellAfter : isPastDue ? checkedAt : null,
    }
  }

  /** Only what was sent is ticked off, so a crash can make it late or double, but not lose it. */
  async function tell({ userId, version, subscriptionId, pastDueSince }: PaymentCustomer, send: NonNullable<SyncConfig['onPaymentFailed']>): Promise<PaymentCustomer | null> {
    // the others wait, and one of them sends it if we are not done by then
    if (!(await db.update(userId, version, { tellAfter: new Date(Date.now() + 60_000) }))) return db.find(userId)
    try {
      await send(userId, `${subscriptionId}:${pastDueSince!.getTime()}`)
    } catch (err) {
      console.error('[sedim/payments] will be tried again', err)
      return db.find(userId)
    }
    for (let i = 0; i < TRIES; i++) {
      const row = await db.find(userId)
      // a newer failure has to be told too
      if (!row?.tellAfter || row.pastDueSince?.getTime() !== pastDueSince!.getTime()) return row
      if (await db.update(userId, row.version, { tellAfter: null })) break
    }
    return db.find(userId)
  }

  async function run(userId: string): Promise<PaymentCustomer | null> {
    for (let i = 0; i < TRIES; i++) {
      const row = await db.find(userId)
      if (!row) return null
      const change = await ask(row)
      // refused if somebody else wrote meanwhile: what they saw can be newer than what we saw
      if (await db.update(userId, row.version, change)) {
        const now = { ...row, ...change, version: row.version + 1 }
        return onPaymentFailed && change.tellAfter && change.tellAfter <= new Date() ? tell(now, onPaymentFailed) : now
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
