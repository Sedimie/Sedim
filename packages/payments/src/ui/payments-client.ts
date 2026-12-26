// src/sedim/payments/ui/payments-client.ts
// Typed calls to the API of payments, for the browser.

// If you change basePath in config.ts, change it here too. If the API is on another origin,
// it must allow this one with CORS and credentials.
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
const API_URL = (typeof process === 'undefined' ? undefined : process.env['NEXT_PUBLIC_API_URL']) ?? env?.['VITE_API_URL'] ?? ''
const BASE = `${API_URL}{{API_BASE_PATH}}`

export type Interval = 'month' | 'year'
export interface Price {
  interval: Interval
  /** In the smallest unit of the currency, such as cents. */
  amount: number
  currency: string
}
export interface Plan {
  name: string
  label: string
  includes: string[]
  prices: Price[]
}
export interface PaymentStatus {
  plan: string
  hasFailed: boolean
  endsAt: string | null
  renewsAt: string | null
  isSubscribed: boolean
}

export class PaymentRequestError extends Error {
  /** `code` is 'network-error' when the server could not be reached. */
  constructor(public code: string) {
    super(code)
  }
}

async function call<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(BASE + path, {
    credentials: 'include',
    ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  }).catch(() => {
    throw new PaymentRequestError('network-error')
  })
  const answer = await response.json().catch(() => ({}))
  if (!response.ok) throw new PaymentRequestError(answer.error ?? 'server-error')
  return answer as T
}

export const paymentsApi = {
  /** `status` is null without a login. */
  load: () => call<{ status: PaymentStatus | null; plans: Plan[] }>(''),
  /** Go to the address it returns:  location.assign(url) */
  checkout: (plan: string, interval: Interval) => call<{ url: string }>('/checkout', { plan, interval }),
  portal: () => call<{ url: string }>('/portal', {}),
}

export function formatPrice({ amount, currency }: Price): string {
  const format = new Intl.NumberFormat([], { style: 'currency', currency, trailingZeroDisplay: 'stripIfInteger' } as Intl.NumberFormatOptions)
  // Stripe counts these two in hundredths, although they have no smaller unit
  const digits = ['isk', 'ugx'].includes(currency) ? 2 : (new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2)
  return format.format(amount / 10 ** digits)
}
