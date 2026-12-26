import { createPaymentsHandler } from '../handler'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FakeStripe, startFakeStripe } from '../templates/fake-stripe'
import type { PaymentsDb } from '../types'
import { type Dialect, makeDb, makePayments, webhook } from './setup'

const DAY = 86_400
let count = 0

describe.each<Dialect>(['sqlite', 'postgres'])('payments on %s', dialect => {
  let db: PaymentsDb
  let fake: FakeStripe
  let payments: ReturnType<typeof makePayments>
  let ann: { id: string; email: string }
  beforeAll(async () => {
    db = await makeDb(dialect)
    fake = await startFakeStripe()
    payments = makePayments(db, fake)
    vi.spyOn(console, 'error').mockImplementation(() => {})
  }, 60_000)
  afterAll(() => fake.stop())
  beforeEach(() => {
    ann = { id: `ann-${count++}`, email: 'ann@example.com' }
    fake.isDown = false
    fake.delay = () => 0
  })
  const customerOf = async (id: string) => (await db.find(id))!.customerId
  /** As if the last question to Stripe was long ago. */
  const forget = async (id: string) => {
    const row = (await db.find(id))!
    await db.update(id, row.version, { checkedAt: new Date(Date.now() - 25 * 3_600_000) })
  }
  const subscribe = async () => {
    const subscription = fake.pay(await payments.checkout(ann, 'pro', 'month'))
    await payments.receive(webhook(fake.event(subscription.customer)))
    return subscription
  }

  it('a purchase counts once Stripe says so, and the end of it too', async () => {
    expect(await payments.planOf(ann.id)).toBe('free')
    const url = await payments.checkout(ann, 'pro', 'month')
    expect(await payments.planOf(ann.id)).toBe('free')
    const subscription = fake.pay(url)
    await payments.receive(webhook(fake.event(subscription.customer, 'checkout.session.completed')))
    expect(await payments.planOf(ann.id)).toBe('pro')
    expect(await payments.statusOf(ann.id)).toMatchObject({ plan: 'pro', isSubscribed: true, hasFailed: false, endsAt: null })
    subscription.items.data[0]!.price.id = 'price_team_month'
    await payments.receive(webhook(fake.event(subscription.customer)))
    expect(await payments.planOf(ann.id)).toBe('team')
    subscription.status = 'canceled'
    await payments.receive(webhook(fake.event(subscription.customer, 'customer.subscription.deleted')))
    expect(await payments.planOf(ann.id)).toBe('free')
  })

  it('refuses forged, old, changed and live events, before it asks Stripe', async () => {
    const { customer } = fake.pay(await payments.checkout(ann, 'pro', 'month'))
    const good = fake.event(customer)
    const before = fake.asked.length
    const bad = [
      fake.event(customer, undefined, { secret: 'whsec_other' }),
      fake.event(customer, undefined, { secret: '' }),
      fake.event(customer, undefined, { at: Math.floor(Date.now() / 1000) - 600 }),
      fake.event(customer, undefined, { livemode: true }),
      { ...good, body: good.body.replace(customer, 'cus_other') },
      { ...good, headers: { 'content-type': 'application/json' } },
      { ...good, body: 'x'.repeat(2 * 1024 * 1024) },
    ]
    for (const event of bad) await expect(payments.receive(webhook(event as typeof good))).rejects.toMatchObject({ name: 'Error', status: expect.any(Number) })
    expect(fake.asked).toHaveLength(before)
    await expect(makePayments(db, fake, { webhookSecret: '' }).receive(webhook(good))).rejects.toThrow('STRIPE_WEBHOOK_SECRET')
    // somebody else's customer in the same Stripe account
    await payments.receive(webhook(fake.event('cus_unknown')))
  })

  it('two clicks, two tabs and two servers give one checkout', async () => {
    const other = makePayments(db, fake)
    fake.delay = () => Math.random() * 20
    const urls = await Promise.all([payments, other, payments, other].map(p => p.checkout(ann, 'pro', 'month').catch(err => err.code)))
    const customer = await customerOf(ann.id)
    const open = [...fake.sessions.values()].filter(s => s.customer === customer && s.status === 'open')
    expect(open).toHaveLength(1)
    for (const url of urls) expect([open[0]!.url, 'try-again']).toContain(url)
    expect(urls).toContain(open[0]!.url)
    // another plan ends the old one
    const next = await payments.checkout(ann, 'team', 'month')
    expect(open[0]!.status).toBe('expired')
    fake.pay(next)
    await expect(payments.checkout(ann, 'pro', 'month')).rejects.toMatchObject({ code: 'already-subscribed' })
  })

  it('refuses plans that do not exist', async () => {
    for (const [plan, interval] of [['free', 'month'], ['toString', 'month'], ['__proto__', 'month'], ['team', 'year'], ['price_pro_month', 'month'], ['pro', 'week']] as const) {
      await expect(payments.checkout(ann, plan, interval as 'month')).rejects.toMatchObject({ code: 'unknown-plan' })
    }
    expect(await db.find(ann.id)).toBeNull()
  })

  it('finds out by itself when an event was lost', async () => {
    const subscription = fake.pay(await payments.checkout(ann, 'pro', 'month'))
    expect(await payments.planOf(ann.id)).toBe('free') // asked less than a minute ago
    await forget(ann.id)
    expect(await payments.planOf(ann.id)).toBe('pro')
    // cancelled at once, which nothing here can know before the hourly check
    subscription.status = 'canceled'
    await payments.checkOld()
    expect(await payments.planOf(ann.id)).toBe('pro') // checked today already
    await forget(ann.id)
    await payments.checkOld()
    expect(await payments.planOf(ann.id)).toBe('free')
  })

  it('goes on with what is known while Stripe is away, but not for ever', async () => {
    const { customer } = await subscribe()
    fake.isDown = true
    await expect(payments.receive(webhook(fake.event(customer)))).rejects.toThrow()
    const change = async (periodEnd: Date) => db.update(ann.id, (await db.find(ann.id))!.version, { periodEnd, checkedAt: new Date(0) })
    await change(new Date(Date.now() - DAY * 1000))
    expect(await payments.planOf(ann.id)).toBe('pro')
    await change(new Date(Date.now() - 4 * DAY * 1000))
    expect(await payments.planOf(ann.id)).toBe('free')
    await forget(ann.id)
    await expect(payments.checkOld()).rejects.toThrow('could not be checked')
  })

  /** For the message about a failed payment that waits. */
  async function aMinuteLater() {
    const row = (await db.find(ann.id))!
    expect(row.tellAfter!.getTime()).toBeGreaterThan(Date.now())
    await db.update(ann.id, row.version, { tellAfter: new Date(Date.now() - 1) })
  }

  it('a failed payment is told, also when the server stops while it sends, or others write meanwhile', async () => {
    const subscription = await subscribe()
    subscription.status = 'past_due'
    let begun = () => {}
    const hasBegun = new Promise<void>(resolve => (begun = resolve))
    const stopped = makePayments(db, fake, { onPaymentFailed: () => new Promise<void>(() => begun()) })
    void stopped.sync(ann.id)
    await hasBegun
    const keys: string[] = []
    const next = makePayments(db, fake, {
      onPaymentFailed: async (user, key) => {
        keys.push(key)
        await payments.sync(user) // as an event that comes in now
      },
    })
    await next.sync(ann.id)
    expect(keys).toEqual([])
    await aMinuteLater()
    await next.sync(ann.id)
    await next.sync(ann.id)
    const row = (await db.find(ann.id))!
    expect(row.tellAfter).toBeNull()
    // the same key as the one that stopped had, so nobody has it twice in the inbox
    expect(keys).toEqual([`${subscription.id}:${row.pastDueSince!.getTime()}`])
  })

  it('a failed payment is told once, and the days of grace do not start again', async () => {
    const onPaymentFailed = vi.fn(async (_user: string, _key: string) => {}).mockRejectedValueOnce(new Error('mail is away'))
    const telling = makePayments(db, fake, { onPaymentFailed })
    const second = makePayments(db, fake, { onPaymentFailed })
    const subscription = await subscribe()
    subscription.status = 'past_due'
    await telling.receive(webhook(fake.event(subscription.customer, 'invoice.payment_failed')))
    const since = (await db.find(ann.id))!.pastDueSince
    expect(since).not.toBeNull()
    await new Promise(resolve => setTimeout(resolve, 5))
    subscription.items.data[0]!.current_period_end += 30 * DAY
    await telling.receive(webhook(fake.event(subscription.customer, 'invoice.payment_failed')))
    expect((await db.find(ann.id))!.pastDueSince).toEqual(since)
    // not again and again, but after a minute
    await telling.sync(ann.id)
    expect(onPaymentFailed.mock.calls).toHaveLength(1)
    await aMinuteLater()
    await Promise.all([telling, second, telling, second].map(p => p.sync(ann.id)))
    // the first one failed, so there is a second one, and no third
    expect(onPaymentFailed.mock.calls).toHaveLength(2)
    expect(onPaymentFailed.mock.calls[0]).toEqual(onPaymentFailed.mock.calls[1])
    subscription.status = 'active'
    await telling.sync(ann.id)
    await new Promise(resolve => setTimeout(resolve, 5))
    subscription.status = 'past_due'
    await telling.sync(ann.id)
    expect(onPaymentFailed.mock.calls).toHaveLength(3)
    expect(await telling.statusOf(ann.id)).toMatchObject({ plan: 'pro', hasFailed: true })
  })

  it('ends everything for a deleted account, or says that it could not', async () => {
    const { customer } = await subscribe()
    fake.subscribe(customer, 'price_team_month') // made by hand in Stripe
    fake.isDown = true
    await expect(payments.checkEnd(ann.id)).rejects.toThrow()
    await expect(payments.endFor(ann.id)).rejects.toThrow()
    expect(await db.find(ann.id)).not.toBeNull()
    fake.isDown = false
    await payments.checkEnd(ann.id)
    expect(await payments.planOf(ann.id)).toBe('pro')
    await payments.endFor(ann.id)
    expect([...fake.subscriptions.values()].filter(s => s.customer === customer && s.status !== 'canceled')).toEqual([])
    expect(await db.find(ann.id)).toBeNull()
    // an open checkout could be paid later
    const url = await payments.checkout(ann, 'pro', 'month')
    await payments.endFor(ann.id)
    expect(() => fake.pay(url)).toThrow('expired')
    await payments.endFor('nobody')
  })

  it('another plan can be chosen while Stripe tells about the page that was closed', async () => {
    await payments.checkout(ann, 'pro', 'month')
    const other = makePayments(db, fake)
    // its event comes while the next page is made, each time
    fake.delay = () => {
      if (fake.asked.at(-1) !== 'POST /v1/checkout/sessions') return 0
      void other.sync(ann.id)
      return 60
    }
    const url = await payments.checkout(ann, 'team', 'month')
    fake.delay = () => 0
    const customer = await customerOf(ann.id)
    expect([...fake.sessions.values()].filter(s => s.customer === customer && s.status === 'open').map(s => s.url)).toEqual([url])
  })

  it('a checkout that begins while the account is deleted can not be paid', async () => {
    fake.delay = () => Math.random() * 15
    for (let i = 0; i < 15; i++) {
      const user = { id: `gone-${dialect}-${i}` }
      let isThere = true
      const handler = createPaymentsHandler({ payments, basePath: '/payments', billingPage: '/billing', getUser: async () => (isThere ? user : null) })
      const buy = async () => {
        await new Promise(resolve => setTimeout(resolve, Math.random() * 60))
        const answer = await handler(new Request('http://localhost/payments/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"plan":"pro","interval":"month"}' }))
        return ((await answer.json()) as { url?: string }).url
      }
      const leave = async () => {
        await payments.endFor(user.id)
        await new Promise(resolve => setTimeout(resolve, Math.random() * 30))
        isThere = false
        await payments.endFor(user.id)
      }
      const [url] = await Promise.all([buy(), buy(), leave()])
      if (url) expect(() => fake.pay(url)).toThrow('expired')
    }
  }, 30_000)

  it('people of another sandbox can buy again and leave, unless they pay there', async () => {
    await payments.checkout(ann, 'pro', 'month')
    const forgetCustomer = async () => fake.customers.delete(await customerOf(ann.id))
    await forgetCustomer()
    fake.sessions.clear()
    await payments.endFor(ann.id)
    expect(await db.find(ann.id)).toBeNull()
    await subscribe()
    await forgetCustomer()
    await expect(payments.endFor(ann.id)).rejects.toThrow('STRIPE_SECRET_KEY')
    expect(await payments.checkout(ann, 'pro', 'month')).toContain('https://')
  })

  it('coming back from Stripe leads to the page, also after too many tries', async () => {
    const handler = createPaymentsHandler({ payments, basePath: '/payments', billingPage: 'http://localhost/billing', getUser: async () => ann })
    const answers = await Promise.all(Array.from({ length: 25 }, () => handler(new Request('http://localhost/payments/return'))))
    expect(new Set(answers.map(a => `${a.status} ${a.headers.get('location')}`))).toEqual(new Set(['303 http://localhost/billing']))
    expect((await handler(new Request('http://localhost/payments/portal', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))).status).toBe(429)
  })

  it('a customer who was deleted in Stripe has nothing, and can buy again', async () => {
    const subscription = await subscribe()
    fake.customers.get(subscription.customer)!.deleted = true
    subscription.status = 'canceled'
    await payments.receive(webhook(fake.event(subscription.customer)))
    expect(await payments.planOf(ann.id)).toBe('free')
    fake.pay(await payments.checkout(ann, 'pro', 'month'))
    expect(await customerOf(ann.id)).not.toBe(subscription.customer)
    // a wrong key must not take the plan from everybody
    await payments.sync(ann.id)
    fake.customers.delete(await customerOf(ann.id))
    await expect(payments.sync(ann.id)).rejects.toThrow('STRIPE_SECRET_KEY')
    expect(await payments.planOf(ann.id)).toBe('pro')
  })

  it('asks Stripe once for many events at the same moment', async () => {
    const { customer } = await subscribe()
    fake.delay = () => 20
    const before = fake.asked.length
    await Promise.all(Array.from({ length: 10 }, () => payments.receive(webhook(fake.event(customer)))))
    expect(fake.asked.length - before).toBeLessThanOrEqual(2)
  })

  it('an old answer of Stripe never overwrites a newer one', async () => {
    const subscription = await subscribe()
    subscription.status = 'past_due'
    fake.delay = () => 80
    const slow = makePayments(db, fake).receive(webhook(fake.event(subscription.customer)))
    await new Promise(resolve => setTimeout(resolve, 30))
    subscription.status = 'unpaid'
    fake.delay = () => 0
    await payments.receive(webhook(fake.event(subscription.customer)))
    await slow
    expect((await db.find(ann.id))!.status).toBe('unpaid')
  })

  it('any order of events on two servers ends in the state of Stripe', async () => {
    const servers = [payments, makePayments(db, fake)]
    fake.delay = () => Math.random() * 15
    for (let round = 0; round < 12; round++) {
      ann = { id: `mix-${dialect}-${round}`, email: 'ann@example.com' }
      const subscription = fake.pay(await payments.checkout(ann, 'pro', 'month'))
      const sent: Promise<unknown>[] = []
      for (let i = 0; i < 12; i++) {
        subscription.status = ['active', 'past_due', 'unpaid', 'canceled'][Math.floor(Math.random() * 4)]!
        const event = fake.event(subscription.customer)
        // late, and sometimes twice
        const deliver = async () => {
          await new Promise(resolve => setTimeout(resolve, Math.random() * 30))
          await servers[Math.floor(Math.random() * 2)]!.receive(webhook(event))
        }
        sent.push(deliver(), ...(Math.random() < 0.3 ? [deliver()] : []))
        await new Promise(resolve => setTimeout(resolve, Math.random() * 5))
      }
      await Promise.all(sent)
      const expected = subscription.status === 'canceled' ? null : subscription.status
      expect((await db.find(ann.id))!.status).toBe(expected)
    }
  }, 30_000)
})
