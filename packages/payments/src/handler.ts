// src/sedim/payments/handler.ts
// The HTTP API of payments as one function from Request to Response, so every framework can use it.

import type { Interval, PaymentUser, Payments } from './service.js'
import { PaymentError } from './types.js'
import { readBytes } from './webhook.js'

const MAX_JSON = 16 * 1024
const MINUTE = 60_000
/** Each of these asks Stripe, which also has limits for the whole app. */
const PER_MINUTE = 20

export interface HandlerConfig {
  payments: Payments
  basePath: string
  /** Your page with the plans. People come back to it from Stripe. */
  billingPage: string
  /** Returns the signed-in user of a request, or null. */
  getUser(request: Request): Promise<PaymentUser | null>
}

export function createPaymentsHandler({ payments, basePath, billingPage, getUser }: HandlerConfig) {
  // shortcut: counted per server, use a shared store if you run very many
  const used = new Map<string, number>()
  let since = Date.now()
  function isOverLimit(user: PaymentUser): boolean {
    if (Date.now() - since > MINUTE) {
      used.clear()
      since = Date.now()
    }
    const count = (used.get(user.id) ?? 0) + 1
    used.set(user.id, count)
    return count > PER_MINUTE
  }

  async function route(request: Request): Promise<unknown> {
    const { pathname } = new URL(request.url)
    const at = `${request.method} ${pathname.slice(pathname.indexOf(basePath) + basePath.length).split('/').filter(Boolean).join('/')}`
    // from Stripe, so without a user. The signature says that it is
    if (at === 'POST webhook') return payments.receive(request)

    const user = await getUser(request)
    const needUser = () => {
      if (!user) throw new PaymentError(401, 'unauthorized')
      if (isOverLimit(user)) throw new PaymentError(429, 'rate-limited')
      return user
    }
    switch (at) {
      case 'GET ':
        return { status: user && (await payments.statusOf(user.id)), plans: await payments.plans() }
      case 'POST checkout': {
        const { plan, interval } = await readJson(request)
        if (typeof plan !== 'string' || typeof interval !== 'string') throw new PaymentError(400, 'bad-request')
        const { id, ...rest } = needUser()
        const url = await payments.checkout({ id, ...rest }, plan, interval as Interval)
        // the account can be deleted meanwhile, in another tab, and then nobody may pay for it
        if (await getUser(request)) return { url }
        await payments.closeCheckout(id)
        throw new PaymentError(401, 'unauthorized')
      }
      case 'POST portal':
        await readJson(request)
        return { url: await payments.portal(needUser().id) }
      case 'GET return':
        // coming here proves nothing. Stripe is asked, in case its event is slower than the browser
        if (user && !isOverLimit(user)) await payments.sync(user.id).catch(err => console.error('[sedim/payments]', err))
        return new Response(null, { status: 303, headers: { location: billingPage, 'cache-control': 'no-store' } })
      default:
        throw new PaymentError(404, 'not-found')
    }
  }

  return async (request: Request): Promise<Response> => {
    try {
      const answer = await route(request)
      return answer instanceof Response ? answer : json(200, answer ?? { ok: true })
    } catch (err) {
      if (!(err instanceof PaymentError)) {
        console.error('[sedim/payments]', err)
        return json(500, { error: 'server-error' })
      }
      if (err.code === 'bad-signature') console.warn('[sedim/payments] An event was refused. If it came from Stripe, STRIPE_WEBHOOK_SECRET is wrong, or a body parser runs before the webhook route.')
      return json(err.status, { error: err.code })
    }
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

async function readJson(request: Request): Promise<Record<string, unknown>> {
  // a form on another website cannot send this type, which keeps forged requests out (CSRF)
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new PaymentError(415, 'json-required')
  try {
    const value: unknown = JSON.parse((await readBytes(request, MAX_JSON)).toString() || '{}')
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch (err) {
    if (err instanceof PaymentError) throw err
  }
  throw new PaymentError(400, 'bad-json')
}
