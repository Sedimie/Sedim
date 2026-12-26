// src/sedim/payment-users.ts
// Connects payments to the users of your app. Fill in the function, payments do not work before.

export const paymentUsers = {
  /** The signed-in user, or null. Take it from your checked session, never from a plain header or the body. */
  getUser: async (_request: Request): Promise<{ id: string; email?: string } | null> => {
    throw new Error('Payments do not know your users yet: write getUser in sedim/payment-users.ts')
  },
}
