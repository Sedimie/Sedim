// src/sedim/payments/ui/Billing.tsx
// The plans, the one you have, and the way to Stripe. It has class names but no styles of its own:
// import billing.css, or write yours.

'use client'

import { useCallback, useEffect, useState } from 'react'
import { formatPrice, type Interval, PaymentRequestError, type PaymentStatus, paymentsApi, type Plan } from './payments-client'

const PROBLEMS: Record<string, string> = {
  'already-subscribed': 'You have a plan already. Use "Manage billing" to change it.',
  'rate-limited': 'That was a bit much. Wait a minute and try again.',
  'try-again': 'That did not work. Please try again.',
  unauthorized: 'Sign in first, then choose a plan.',
}
const problemOf = (err: unknown) => PROBLEMS[err instanceof PaymentRequestError ? err.code : ''] ?? 'That did not work. Check your connection and try again. You were not charged.'
const day = (date: string) => new Date(date).toLocaleDateString([], { dateStyle: 'long' })

function Status({ status, plans }: { status: PaymentStatus; plans: Plan[] }) {
  const label = plans.find(p => p.name === status.plan)?.label ?? 'Free'
  return (
    <>
      <p>
        Your plan is <strong>{label}</strong>.{status.endsAt && ` It ends on ${day(status.endsAt)}.`}
        {status.renewsAt && ` It renews on ${day(status.renewsAt)}.`}
      </p>
      {status.hasFailed && <p role="alert">Your last payment did not go through. Open "Manage billing" and update your card.</p>}
    </>
  )
}

export function Billing() {
  const [data, setData] = useState<{ status: PaymentStatus | null; plans: Plan[] } | null>(null)
  const [interval, setInterval] = useState<Interval>('month')
  const [isLeaving, setIsLeaving] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    await paymentsApi.load().then(setData, err => setError(problemOf(err)))
  }, [])
  useEffect(() => {
    void load()
    // back from Stripe with the back button: the browser shows the old page, with its buttons still off
    const shown = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      setIsLeaving(false)
      void load()
    }
    addEventListener('pageshow', shown)
    return () => removeEventListener('pageshow', shown)
  }, [load])

  async function go(where: Promise<{ url: string }>) {
    setError('')
    setIsLeaving(true)
    try {
      location.assign((await where).url)
    } catch (err) {
      setIsLeaving(false)
      setError(problemOf(err))
    }
  }

  if (!data) {
    if (!error) return <p className="billing">Loading...</p>
    return (
      <p className="billing">
        The plans could not be loaded.{' '}
        <button type="button" onClick={() => void load()}>
          Try again
        </button>
      </p>
    )
  }
  const { status, plans } = data
  const intervals = (['month', 'year'] as const).filter(i => plans.some(p => p.prices.some(price => price.interval === i)))
  const shown = intervals.includes(interval) ? interval : intervals[0]
  return (
    <section className="billing" aria-label="Billing">
      <h2>Plans</h2>
      {status && <Status status={status} plans={plans} />}
      {status?.isSubscribed && (
        <button type="button" disabled={isLeaving} onClick={() => void go(paymentsApi.portal())}>
          Manage billing
        </button>
      )}
      {error && <p role="alert">{error}</p>}
      {intervals.length > 1 && (
        <fieldset>
          <legend>Pay</legend>
          {intervals.map(i => (
            <label key={i}>
              <input type="radio" name="billing-interval" checked={shown === i} onChange={() => setInterval(i)} />
              {i === 'month' ? 'Monthly' : 'Yearly'}
            </label>
          ))}
        </fieldset>
      )}
      <ul>
        {plans.map(plan => {
          const price = plan.prices.find(p => p.interval === shown) ?? plan.prices[0]
          const isMine = status?.plan === plan.name
          return (
            <li key={plan.name} data-current={isMine ? '' : undefined}>
              <h3>{plan.label}</h3>
              <p>
                {price ? (
                  <>
                    <strong>{formatPrice(price)}</strong> a {price.interval}
                  </>
                ) : (
                  'Not available right now'
                )}
              </p>
              {plan.includes.length > 0 && (
                <ul>
                  {plan.includes.map(text => (
                    <li key={text}>{text}</li>
                  ))}
                </ul>
              )}
              {isMine && <p>Your plan</p>}
              {!status?.isSubscribed && price && (
                <button type="button" disabled={isLeaving} onClick={() => void go(paymentsApi.checkout(plan.name, price.interval))}>
                  Choose {plan.label}
                </button>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
