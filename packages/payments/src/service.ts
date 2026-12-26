// src/sedim/payments/service.ts
// What your app asks for: the plan of a person, a checkout, the billing pages of Stripe.

import { type AccessRules, needsCheck, planAt } from './access.js'
import { isMissing, type Stripe, UnknownCustomer } from './stripe.js'
import { createSync, type SyncConfig } from './sync.js'
import { type PaymentCustomer, PaymentError } from './types.js'
import { customerOfEvent } from './webhook.js'

const HOUR = 3_600_000
const TRIES = 5
/** A page of your app does not wait longer for Stripe. */
const PATIENCE_MS = 3000

export type Interval = 'month' | 'year'
export interface PaymentUser {
  id: string
  email?: string | null | undefined
}
export interface PaymentsConfig extends Omit<SyncConfig, 'stripe'>, AccessRules {
  stripe: Stripe | null
  webhookSecret: string | undefined
  /** Where Stripe sends people back to. */
  returnUrl: string
}

export interface PriceView {
  interval: Interval
  /** In the smallest unit of the currency, such as cents. */
  amount: number
  currency: string
}
export interface PlanView {
  name: string
  label: string
  includes: string[]
  prices: PriceView[]
}
export interface PaymentStatus {
  plan: string
  /** A payment failed, and the person has to do something. */
  hasFailed: boolean
  endsAt: Date | null
  renewsAt: Date | null
  /** Has a subscription, so there is something to manage, and no second one can be bought. */
  isSubscribed: boolean
}

export function createPayments(config: PaymentsConfig) {
  const { db, plans, returnUrl } = config
  const stripe = (): Stripe => {
    if (!config.stripe) throw new Error('STRIPE_SECRET_KEY is missing. Take the test key from https://dashboard.stripe.com/test/apikeys')
    return config.stripe
  }
  const sync = createSync({ ...config, stripe })

  /** The row, after asking Stripe if something seems to be missing in it. */
  async function rowOf(userId: string): Promise<PaymentCustomer | null> {
    const row = await db.find(userId)
    const checkedAt = new Date()
    if (!row || !needsCheck(row, checkedAt)) return row
    // only one request asks, the others go on with what is known
    if (!(await db.update(userId, row.version, { checkedAt }))) return db.find(userId)
    let timer: NodeJS.Timeout | undefined
    const patience = new Promise<PaymentCustomer>(resolve => (timer = setTimeout(resolve, PATIENCE_MS, row)))
    const asked = sync(userId).catch(err => {
      console.error('[sedim/payments] Stripe could not be asked, so the last known state counts', err)
      return row
    })
    return Promise.race([asked, patience]).finally(() => clearTimeout(timer))
  }

  async function newCustomer(user: PaymentUser): Promise<string> {
    return (await stripe().customers.create({ ...(user.email && { email: user.email }), metadata: { userId: user.id } })).id
  }

  /** Ends an open checkout. Fails if somebody just paid there. */
  const expire = (id: string) => stripe().checkout.sessions.expire(id)

  const lookBeforeEnd = (userId: string) =>
    sync(userId).catch(async err => {
      const known = await db.find(userId)
      // the key can be the wrong one, so somebody who pays is not let go
      if (err instanceof UnknownCustomer && known && !known.subscriptionId) return { ...known, checkoutId: null }
      throw err
    })

  async function readPrice(id: string, interval: Interval): Promise<PriceView> {
    const { unit_amount, currency } = await stripe().prices.retrieve(id)
    if (unit_amount === null) throw new Error(`${id} has no fixed amount`)
    return { interval, amount: unit_amount, currency }
  }
  // everybody can open the page with the plans, so it does not ask Stripe each time, also when that fails
  const prices = new Map<string, { price: Promise<PriceView>; until: number }>()
  function priceOf(id: string, interval: Interval): Promise<PriceView> {
    const known = prices.get(id)
    if (known && known.until > Date.now()) return known.price
    const entry = { price: readPrice(id, interval), until: Date.now() + HOUR / 6 }
    prices.set(id, entry)
    entry.price.catch(() => (entry.until = Date.now() + 10_000))
    return entry.price
  }

  return {
    sync,

    /** The plan somebody has now, or 'free'. Ask it on the server before you do something that costs money. */
    planOf: async (userId: string): Promise<string> => planAt(await rowOf(userId), new Date(), config),

    /** What the billing page shows. */
    async statusOf(userId: string): Promise<PaymentStatus> {
      const row = await rowOf(userId)
      return {
        plan: planAt(row, new Date(), config),
        hasFailed: row !== null && ['past_due', 'unpaid', 'incomplete'].includes(row.status ?? ''),
        endsAt: row?.cancelAt ?? null,
        renewsAt: row?.cancelAt || row?.status !== 'active' ? null : row.periodEnd,
        isSubscribed: Boolean(row?.subscriptionId),
      }
    },

    /** The plans with their prices, as they are in Stripe. */
    plans: (): Promise<PlanView[]> =>
      Promise.all(
        Object.entries(plans).map(async ([name, plan]) => {
          const wanted = (['month', 'year'] as const).flatMap(interval => (plan!.prices[interval] ? [priceOf(plan!.prices[interval], interval)] : []))
          const views = await Promise.all(wanted).catch(err => {
            console.error(`[sedim/payments] the prices of "${name}" could not be read. Are the ids in plans.ts right?`, err)
            return []
          })
          return { name, label: plan!.label, includes: plan!.includes ?? [], prices: views }
        }),
      ),

    /** The address of Stripe's checkout page. Nobody can have two subscriptions, or two open checkouts. */
    async checkout(user: PaymentUser, planName: string, interval: Interval): Promise<string> {
      const price = Object.hasOwn(plans, planName) ? plans[planName]!.prices[interval] : undefined
      if (!price) throw new PaymentError(400, 'unknown-plan')

      if (!(await db.find(user.id))) {
        const empty = { checkoutId: null, subscriptionId: null, priceId: null, status: null, periodEnd: null, cancelAt: null, pastDueSince: null, tellAfter: null }
        // with two at once, the first one counts, and the other customer stays empty in Stripe
        await db.add({ userId: user.id, customerId: await newCustomer(user), version: 0, checkedAt: new Date(), ...empty })
      }
      for (let i = 0; i < TRIES; i++) {
        const known = await db.find(user.id)
        if (!known) break // the account is being deleted
        try {
          const row = await sync(user.id)
          if (!row) break
          if (row.subscriptionId) throw new PaymentError(409, 'already-subscribed')
          if (row.checkoutId) {
            const open = await stripe().checkout.sessions.retrieve(row.checkoutId)
            if (open.status === 'open' && open.metadata?.['price'] === price && open.url) return open.url
            // another plan. If this fails, somebody just paid there, and the next round sees it
            if (open.status === 'open') await expire(open.id).catch(() => {})
            continue
          }
          const session = await stripe().checkout.sessions.create({
            mode: 'subscription',
            customer: row.customerId,
            line_items: [{ price, quantity: 1 }],
            metadata: { price },
            success_url: returnUrl,
            cancel_url: returnUrl,
          })
          // stored before anybody gets the address, so there is never a second one to pay at
          // an event can have changed the row meanwhile, which is fine as long as nothing was opened or bought
          for (let now: PaymentCustomer | null = row; now?.customerId === row.customerId && !now.checkoutId && !now.subscriptionId; now = await db.find(user.id)) {
            if (await db.update(user.id, now.version, { checkoutId: session.id })) return session.url!
          }
          await expire(session.id).catch(err => console.error('[sedim/payments]', err))
        } catch (err) {
          if (!(err instanceof UnknownCustomer) && !isMissing(err, 'customer')) throw err
          // deleted in Stripe, or from another sandbox: the person starts anew
          const now = await db.find(user.id)
          if (now?.customerId === known.customerId) await db.update(user.id, now.version, { customerId: await newCustomer(user), checkoutId: null, subscriptionId: null, priceId: null, status: null })
        }
      }
      throw new PaymentError(409, 'try-again')
    },

    /** Closes the page to pay at, if one is open. */
    async closeCheckout(userId: string): Promise<void> {
      const row = await db.find(userId)
      if (row?.checkoutId) await expire(row.checkoutId)
    },

    /** The address of Stripe's page to change the card or the plan, to cancel, and to see invoices. */
    async portal(userId: string): Promise<string> {
      const row = await db.find(userId)
      if (!row) throw new PaymentError(409, 'no-subscription')
      return (await stripe().billingPortal.sessions.create({ customer: row.customerId, return_url: returnUrl })).url
    },

    /** Takes an event from Stripe. If this throws, Stripe sends it again later. */
    async receive(request: Request): Promise<void> {
      if (!config.webhookSecret) throw new Error('STRIPE_WEBHOOK_SECRET is missing')
      const customerId = await customerOfEvent(stripe(), request, config.webhookSecret)
      const row = customerId && (await db.findByCustomer(customerId))
      if (row) await sync(row.userId)
    },

    /** Throws if `endFor` would not work now, for example while Stripe is away. Ask before you delete anything. */
    async checkEnd(userId: string): Promise<void> {
      await lookBeforeEnd(userId)
    },

    /** For deleted accounts: ends the subscription now. Delete the account only if this did not throw. */
    async endFor(userId: string): Promise<void> {
      for (let i = 0; i < TRIES; i++) {
        const row = await lookBeforeEnd(userId)
        if (!row) return
        // a page that is still open could be paid later. If this fails, somebody just paid, and the next round sees it
        if (row.checkoutId) await expire(row.checkoutId).catch(() => {})
        // somebody else can have ended it just now, and the next round sees it
        else if (row.subscriptionId) await stripe().subscriptions.cancel(row.subscriptionId).catch(err => { if (!isMissing(err)) throw err })
        // not if a new checkout came meanwhile
        else if (await db.delete(userId, row.version)) return
      }
      throw new Error(`The subscriptions of ${userId} could not be ended`)
    },

    /** Asks Stripe about everybody who was not checked for a day, in case an event was lost. Run it every hour. */
    async checkOld(most = 500): Promise<void> {
      let failed = 0
      for (const { userId, version } of await db.listUnchecked(new Date(Date.now() - 20 * HOUR), most)) {
        // marked first, so one that fails does not hold up the others the next time
        if (!(await db.update(userId, version, { checkedAt: new Date() }))) continue
        try {
          await sync(userId)
        } catch (err) {
          console.error('[sedim/payments]', err)
          if (++failed === 5) break // Stripe is probably away
        }
      }
      if (failed > 0) throw new Error('Some people could not be checked with Stripe')
    },
  }
}

export type Payments = ReturnType<typeof createPayments>
