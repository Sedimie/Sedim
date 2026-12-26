// src/sedim/payments/types.ts

/** The copy of what Stripe knows about one person. Only sync.ts writes the lower half. */
export interface PaymentCustomer {
  userId: string
  customerId: string
  /** Goes up with every change. A change that was based on an older version is refused. */
  version: number
  /** When Stripe was last asked, or should have been. */
  checkedAt: Date
  /** The one checkout page that is open, or null. */
  checkoutId: string | null

  /** The running subscription. All below is null without one. */
  subscriptionId: string | null
  priceId: string | null
  /** As Stripe calls it: active, trialing, past_due, unpaid, paused or incomplete. */
  status: string | null
  /** Until when it is paid. */
  periodEnd: Date | null
  /** Set when it will end, because the person cancelled. */
  cancelAt: Date | null
  /** When we first saw that a payment failed. */
  pastDueSince: Date | null
  /** From when on the person has to be told about that. Null when they were told, or have nothing to hear. */
  tellAfter: Date | null
}

export interface PaymentsDb {
  find(userId: string): Promise<PaymentCustomer | null>
  findByCustomer(customerId: string): Promise<PaymentCustomer | null>
  /** Does nothing if the person has a row already. */
  add(row: PaymentCustomer): Promise<void>
  /** Only if the row still has this version. Says whether it did. */
  update(userId: string, version: number, change: Partial<Omit<PaymentCustomer, 'userId' | 'version'>>): Promise<boolean>
  /** Those that were not checked for the longest time. */
  listUnchecked(checkedBefore: Date, limit: number): Promise<PaymentCustomer[]>
  /** Only if the row still has this version. Says whether it did. */
  delete(userId: string, version: number): Promise<boolean>
}

export class PaymentError extends Error {
  constructor(
    public status: number,
    public code: string,
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}
