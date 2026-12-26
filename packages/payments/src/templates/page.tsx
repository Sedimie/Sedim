// src/app/billing/page.tsx
// People can see the plans without a login. Stripe sends them back to this page.

import { Billing } from '@/sedim/payments/ui/Billing'
// #if styled
import '@/sedim/payments/ui/billing.css'
// #endif

export default function BillingPage() {
  return (
    <main>
      <Billing />
    </main>
  )
}
