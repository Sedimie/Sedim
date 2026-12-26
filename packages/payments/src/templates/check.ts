// src/sedim/payments/check.ts
// Checks payments with your database: npx tsx --test {{SRC_DIR}}/sedim/payments/check.ts
// It brings a small Stripe of its own, so it needs no key and no network.
// #if postgres | mysql | mongodb
// It uses DATABASE_URL and updates the tables there, so point that to a test database.
// #endif

import assert from 'node:assert/strict'
// #if drizzle | prisma
import { execSync } from 'node:child_process'
// #endif
// #if sqlite
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
// #endif
import { after, before, test } from 'node:test'
import { type FakeStripe, startFakeStripe } from './fake-stripe'
import type { Payments } from './service'

// #if sqlite
const dir = mkdtempSync(path.join(tmpdir(), 'payments-check-'))
process.env['DATABASE_URL'] = `file:${path.join(dir, 'test.db')}`
// #endif
const API = '{{API_BASE_PATH}}'
/** New people in each run, because the database can keep those of the last. */
const RUN = Date.now().toString(36)
const [ann, ben, cat] = [`ann-${RUN}`, `ben-${RUN}`, `cat-${RUN}`]

let stripe: FakeStripe
let payments: Payments
let ask: (user: string | null, method: string, path: string, body?: string, headers?: Record<string, string>) => Promise<{ status: number; headers: Headers; body: any }> // eslint-disable-line @typescript-eslint/no-explicit-any
const checkout = (user: string | null, plan = 'pro', interval = 'month') => ask(user, 'POST', '/checkout', JSON.stringify({ plan, interval }))
const send = ({ body, headers }: { body: string; headers: Record<string, string> }) => ask(null, 'POST', '/webhook', body, headers)
const planOf = async (user: string) => (await ask(user, 'GET', '')).body.status.plan as string

before(async () => {
  // #if drizzle
  execSync('npx drizzle-kit push --force', { stdio: ['ignore', 'ignore', 'pipe'] })
  // #endif
  // #if prisma
  execSync('npx prisma db push', { stdio: ['ignore', 'ignore', 'pipe'] })
  // #endif
  stripe = await startFakeStripe()
  // for your app too, which is started below
  Object.assign(process.env, { STRIPE_SECRET_KEY: 'sk_test_check', STRIPE_WEBHOOK_SECRET: stripe.webhookSecret, STRIPE_TEST_SERVER: stripe.url })
  // loaded now, because it connects to the database
  const [{ createPayments }, { createPaymentsHandler }, { connectStripe }, { paymentsDb: db }] = await Promise.all([import('./service'), import('./handler'), import('./stripe'), import('../payments-adapter')])
  // your own plans load, and are not used here
  await import('./config')
  payments = createPayments({
    db,
    stripe: connectStripe('sk_test_check', stripe.url),
    webhookSecret: stripe.webhookSecret,
    returnUrl: `http://localhost${API}/return`,
    plans: { pro: { label: 'Pro', prices: { month: 'price_month', year: 'price_year' } } },
    graceDays: 7,
  })
  const handler = createPaymentsHandler({
    payments,
    basePath: API,
    billingPage: 'http://localhost/billing',
    getUser: async request => {
      const id = request.headers.get('x-user')
      return id ? { id } : null
    },
  })
  ask = async (user, method, path, body, headers) => {
    const response = await handler(
      new Request(`http://localhost${API}${path}`, { method, headers: { 'content-type': 'application/json', ...(user && { 'x-user': user }), ...headers }, ...(body !== undefined && { body }) }),
    )
    const text = await response.text()
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null }
  }
})
after(() => {
  stripe.stop()
  // #if sqlite
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  // #endif
  // the database connection would keep this open
  setTimeout(() => process.exit(), 100).unref()
})

test('only a payment gives a plan, and only to the one who paid', async () => {
  const { status, body } = await checkout(ann)
  assert.equal(status, 200, JSON.stringify(body))
  // a second click leads to the same page
  assert.equal((await checkout(ann)).body.url, body.url)
  assert.equal(await planOf(ann), 'free')
  const { customer } = stripe.pay(body.url)
  assert.equal((await send(stripe.event(customer))).status, 200)
  assert.equal(await planOf(ann), 'pro')
  assert.equal(await payments.planOf(ann), 'pro')
  assert.equal(await planOf(ben), 'free')
  // no second subscription
  assert.equal((await checkout(ann)).body.error, 'already-subscribed')
  assert.match((await ask(ann, 'POST', '/portal', '{}')).body.url, new RegExp(customer))
  assert.equal((await ask(ben, 'POST', '/portal', '{}')).body.error, 'no-subscription')
})

test('coming back from Stripe asks Stripe, and believes nobody else', async () => {
  const { url } = (await checkout(ben)).body
  const back = await ask(ben, 'GET', '/return?plan=pro&success=true')
  assert.deepEqual([back.status, back.headers.get('location')], [303, 'http://localhost/billing'])
  assert.equal(await planOf(ben), 'free')
  const subscription = stripe.pay(url)
  // before any event came
  await ask(ben, 'GET', '/return')
  assert.equal(await planOf(ben), 'pro')
  subscription.status = 'canceled'
  await send(stripe.event(subscription.customer, 'customer.subscription.deleted'))
  assert.equal(await planOf(ben), 'free')
})

test('forged events, strangers and unknown plans are refused', async () => {
  const good = stripe.event('cus_x')
  assert.equal((await send(good)).status, 200)
  assert.equal((await send({ ...good, body: good.body.replace('cus_x', 'cus_y') })).status, 400)
  assert.equal((await send(stripe.event('cus_x', undefined, { secret: 'whsec_other' }))).status, 400)
  assert.equal((await send(stripe.event('cus_x', undefined, { livemode: true }))).status, 400)
  for (const path of ['/checkout', '/portal']) assert.equal((await ask(null, 'POST', path, '{"plan":"pro","interval":"month"}')).status, 401)
  assert.equal((await checkout(cat, 'free')).body.error, 'unknown-plan')
  assert.equal((await checkout(cat, 'toString')).body.error, 'unknown-plan')
  // a form on another website
  assert.equal((await ask(cat, 'POST', '/portal', '{}', { 'content-type': 'text/plain' })).status, 415)
  // everybody can see the plans
  assert.equal((await ask(null, 'GET', '')).body.plans[0].prices.length, 2)
})

test('a deleted account does not pay any more', async () => {
  const subscription = stripe.pay((await checkout(cat)).body.url)
  stripe.isDown = true
  await assert.rejects(payments.endFor(cat))
  stripe.isDown = false
  await payments.endFor(cat)
  assert.equal(subscription.status, 'canceled')
})
// #if testing

test('the routes are in your app, ask for a login, and get the events of Stripe unchanged', async () => {
  const { startApp } = await import('../testing')
  const running = await startApp()
  try {
    const visitor = running.visitor()
    assert.equal((await visitor.post(`${API}/portal`, {})).status, 401)
    const { body, headers } = stripe.event('cus_x')
    // 400 here means that a body parser of your app runs before the route of the webhook
    assert.equal((await visitor.request('POST', `${API}/webhook`, body, headers)).status, 200)
  } finally {
    running.stop()
  }
})
// #endif
