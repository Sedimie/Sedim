// src/sedim/payments/fake-stripe.ts
// A small Stripe for tests, on this computer. It knows only what payments use. Your app never loads it.

import { createHmac, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const DAY = 86_400
const seconds = (date = Date.now()) => Math.floor(date / 1000)

interface Customer {
  id: string
  deleted?: boolean
}
interface Session {
  id: string
  customer: string
  status: 'open' | 'complete' | 'expired'
  url: string
  metadata: Record<string, string>
}
export interface FakeSubscription {
  id: string
  customer: string
  status: string
  created: number
  cancel_at: number | null
  cancel_at_period_end: boolean
  items: { data: { price: { id: string }; current_period_end: number }[] }
}

export async function startFakeStripe(webhookSecret = 'whsec_test') {
  const customers = new Map<string, Customer>()
  const sessions = new Map<string, Session>()
  const subscriptions = new Map<string, FakeSubscription>()
  const id = (kind: string) => `${kind}_${randomUUID().replaceAll('-', '')}`
  const control = {
    /** Answers with errors, as if Stripe was away. */
    isDown: false,
    /** Waits this long before an answer leaves, after it was made. */
    delay: () => 0,
    /** Every request that came. */
    asked: [] as string[],
  }

  class Refusal extends Error {
    constructor(
      public status: number,
      message: string,
      public code?: string,
      public param?: string,
    ) {
      super(message)
    }
  }
  function get<T>(from: Map<string, T>, key: string, param: string): T {
    const found = from.get(key)
    if (!found) throw new Refusal(404, `No such ${param}: '${key}'`, 'resource_missing', param)
    return found
  }
  function customerFor(key: string): Customer {
    const customer = get(customers, key, 'customer')
    if (customer.deleted) throw new Refusal(400, `No such customer: '${key}'`, 'resource_missing', 'customer')
    return customer
  }

  function answer(method: string, path: string, input: URLSearchParams): unknown {
    const [, , kind = '', a = '', b = '', c = ''] = path.split('/')
    if (kind === 'customers' && method === 'POST') {
      const customer = { id: id('cus') }
      customers.set(customer.id, customer)
      return { ...customer, object: 'customer' }
    }
    if (kind === 'customers') return get(customers, a, 'customer')
    if (kind === 'subscriptions' && method === 'GET') {
      const customer = customerFor(input.get('customer') ?? '').id
      return { object: 'list', has_more: false, data: [...subscriptions.values()].filter(s => s.customer === customer && s.status !== 'canceled') }
    }
    if (kind === 'subscriptions' && method === 'DELETE') {
      const subscription = get(subscriptions, a, 'id')
      if (subscription.status === 'canceled') throw new Refusal(404, 'No such subscription', 'resource_missing', 'id')
      return Object.assign(subscription, { status: 'canceled' })
    }
    if (kind === 'prices') return { id: a, object: 'price', unit_amount: a.includes('year') ? 12000 : 1200, currency: 'usd' }
    if (kind === 'billing_portal') return { url: `https://billing.stripe.test/${customerFor(input.get('customer') ?? '').id}` }
    if (kind === 'checkout' && a === 'sessions') {
      if (method === 'POST' && !b) {
        const { id: customer } = customerFor(input.get('customer') ?? '')
        const session: Session = { id: id('cs_test'), customer, status: 'open', url: '', metadata: { price: input.get('line_items[0][price]') ?? '' } }
        session.url = `https://checkout.stripe.test/${session.id}`
        sessions.set(session.id, session)
        return { ...session }
      }
      const session = get(sessions, b, 'session')
      if (c === 'expire') {
        if (session.status !== 'open') throw new Refusal(400, 'Only Checkout Sessions with a status of `open` can be expired.')
        session.status = 'expired'
      }
      return { ...session, url: session.status === 'open' ? session.url : null }
    }
    throw new Refusal(404, `The fake Stripe does not know ${method} ${path}`)
  }

  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const url = new URL(request.url ?? '/', 'http://localhost')
    const method = request.method ?? 'GET'
    control.asked.push(`${method} ${url.pathname}`)
    let status = 200
    let text: string
    try {
      if (control.isDown) throw new Refusal(503, 'away')
      text = JSON.stringify(answer(method, url.pathname, body ? new URLSearchParams(body) : url.searchParams))
    } catch (err) {
      const { status: code = 500, message, ...rest } = err as Refusal
      status = code
      text = JSON.stringify({ error: { type: status < 500 ? 'invalid_request_error' : 'api_error', message, ...rest } })
    }
    const wait = control.delay()
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
    response.writeHead(status, { 'content-type': 'application/json' }).end(text)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

  return Object.assign(control, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    webhookSecret,
    customers,
    sessions,
    subscriptions,
    stop: () => {
      server.closeAllConnections()
      server.close()
    },

    /** Somebody pays on the checkout page with this address. */
    pay(checkoutUrl: string, days = 30): FakeSubscription {
      const session = get(sessions, checkoutUrl.split('/').at(-1)!, 'session')
      if (session.status !== 'open') throw new Error(`This checkout is ${session.status}`)
      session.status = 'complete'
      return this.subscribe(session.customer, session.metadata['price']!, days)
    },
    subscribe(customer: string, price: string, days = 30): FakeSubscription {
      const items = { data: [{ price: { id: price }, current_period_end: seconds() + days * DAY }] }
      const subscription = { id: id('sub'), customer, status: 'active', created: seconds(), cancel_at: null, cancel_at_period_end: false, items }
      subscriptions.set(subscription.id, subscription)
      return subscription
    },
    /** An event as Stripe signs it. `change` can make it a forged one. */
    event(customer: string, type = 'customer.subscription.updated', change: { livemode?: boolean; secret?: string; at?: number } = {}) {
      const body = JSON.stringify({ id: id('evt'), object: 'event', type, livemode: change.livemode ?? false, data: { object: { id: id('sub'), object: 'subscription', customer } } }, null, 2)
      const at = change.at ?? seconds()
      const signature = createHmac('sha256', change.secret ?? webhookSecret).update(`${at}.${body}`).digest('hex')
      return { body, headers: { 'content-type': 'application/json', 'stripe-signature': `t=${at},v1=${signature}` } }
    },
  })
}

export type FakeStripe = Awaited<ReturnType<typeof startFakeStripe>>
