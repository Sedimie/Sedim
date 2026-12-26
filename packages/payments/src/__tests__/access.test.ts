import { expect, it } from 'vitest'
import { needsCheck, planAt } from '../access'
import { connectStripe } from '../stripe'
import type { PaymentCustomer } from '../types'
import { formatPrice } from '../ui/payments-client'
import { plans } from './setup'

const DAY = 86_400_000
const now = new Date('2026-06-15T12:00:00Z')
const days = (n: number) => new Date(now.getTime() + n * DAY)
const paid: PaymentCustomer = { userId: 'u', customerId: 'cus_1', version: 1, checkedAt: days(-1), checkoutId: null, subscriptionId: 'sub_1', priceId: 'price_pro_month', status: 'active', periodEnd: days(10), cancelAt: null, pastDueSince: null, tellAfter: null }

it.each<[string, Partial<PaymentCustomer>, string]>([
  ['paid', {}, 'pro'],
  ['the yearly price', { priceId: 'price_pro_year' }, 'pro'],
  ['another plan', { priceId: 'price_team_month' }, 'team'],
  ['in a trial', { status: 'trialing' }, 'pro'],
  ['a price that is not in plans.ts', { priceId: 'price_other' }, 'free'],
  ['the name of a plan is no price', { priceId: 'pro' }, 'free'],
  ['the renewal is late', { periodEnd: days(-2.9) }, 'pro'],
  ['the renewal never came', { periodEnd: days(-3) }, 'free'],
  ['cancelled, with time left', { cancelAt: days(0.01) }, 'pro'],
  ['cancelled and over', { cancelAt: now }, 'free'],
  ['payment failed 6 days ago', { status: 'past_due', pastDueSince: days(-6.9) }, 'pro'],
  ['payment failed 7 days ago', { status: 'past_due', pastDueSince: days(-7) }, 'free'],
  ['payment failed, nobody knows when', { status: 'past_due' }, 'free'],
  ...['unpaid', 'paused', 'incomplete', 'canceled', 'incomplete_expired', 'something new'].map((status): [string, Partial<PaymentCustomer>, string] => [status, { status, pastDueSince: now }, 'free']),
  ['no end known', { periodEnd: null }, 'free'],
  ['nothing bought', { subscriptionId: null, priceId: null, status: null, periodEnd: null }, 'free'],
])('%s', (_, change, plan) => {
  expect(planAt({ ...paid, ...change }, now, { plans, graceDays: 7 })).toBe(plan)
})

it('somebody without a row is on the free plan', () => expect(planAt(null, now, { plans, graceDays: 7 })).toBe('free'))

it('asks Stripe only when something seems to be missing, and once a minute', () => {
  expect(needsCheck(paid, now)).toBe(false)
  for (const change of [{ periodEnd: now }, { cancelAt: now }, { status: 'past_due' }, { status: 'unpaid' }, { checkoutId: 'cs_1' }]) {
    expect(needsCheck({ ...paid, ...change }, now)).toBe(true)
    expect(needsCheck({ ...paid, ...change, checkedAt: new Date(now.getTime() - 59_000) }, now)).toBe(false)
  }
})

it('takes test keys only', () => {
  for (const key of ['sk_live_x', 'rk_live_x', 'rkcs_live_x', 'pk_test_x', ' sk_test_x', 'x']) expect(() => connectStripe(key)).toThrow('test key')
  for (const key of ['rk_test_x', 'rkcs_test_x']) expect(connectStripe(key)).not.toBeNull()
  expect(connectStripe(undefined)).toBeNull()
})

it('shows prices as Stripe counts them', () => {
  const show = (amount: number, currency: string) => formatPrice({ interval: 'month', amount, currency }).replace(/[^\d.,]/g, '')
  expect(show(1200, 'usd')).toBe('12')
  expect(show(1250, 'usd')).toBe('12.50')
  expect(show(299000, 'huf')).toBe('2,990')
  expect(show(50000, 'isk')).toBe('500')
  expect(show(500, 'jpy')).toBe('500')
  expect(show(12500, 'kwd')).toBe('12.500')
})
