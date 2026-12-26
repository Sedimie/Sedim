// src/sedim/payments/webhook.ts
// Reads what Stripe sends. An event only says whom to ask about, sync.ts asks Stripe what is true.

import type { Stripe } from './stripe.js'
import { PaymentError } from './types.js'

const MAX_BYTES = 1024 * 1024

/** The id of the customer an event is about, or null. Throws if it is not from Stripe. */
export async function customerOfEvent(stripe: Stripe, request: Request, secret: string): Promise<string | null> {
  const signature = request.headers.get('stripe-signature')
  if (!signature) throw new PaymentError(400, 'no-signature')
  // the exact bytes, because they are what was signed
  const body = await readBytes(request, MAX_BYTES)

  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(body, signature, secret) // also refuses events older than 5 minutes
  } catch (err) {
    throw new PaymentError(400, 'bad-signature', { cause: err })
  }
  if (event.livemode) throw new PaymentError(400, 'test-mode-only')

  const about = event.data.object as { object?: string; id?: string; customer?: string | { id: string } | null }
  if (about.object === 'customer') return about.id ?? null
  return (typeof about.customer === 'object' ? about.customer?.id : about.customer) ?? null
}

export async function readBytes(request: Request, max: number): Promise<Buffer> {
  const parts: Uint8Array[] = []
  let size = 0
  const reader = request.body?.getReader()
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength
    if (size > max) {
      await reader?.cancel()
      throw new PaymentError(413, 'too-big')
    }
    parts.push(part.value)
  }
  return Buffer.concat(parts)
}
