// src/sedim/payments/links.ts
// Connects payments to the other Sedim modules in this app. `sedim add` keeps this file up to date.

// #if notifications
import { notifications } from '../notifications/index.js'
// #endif
import type { PaymentsConfig } from './service.js'

export const paymentLinks: Pick<PaymentsConfig, 'onPaymentFailed'> = {
  // #if notifications
  // the same key again sends nothing, so each failed payment is told once
  onPaymentFailed: (userId, key) =>
    notifications.send('payments.failed', {
      to: userId,
      key,
      title: 'Your payment did not go through',
      body: 'Please update your card, so you keep your plan.',
      url: '/billing',
    }),
  // #endif
}
