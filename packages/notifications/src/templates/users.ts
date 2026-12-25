// src/sedim/notification-users.ts
// Connects notifications to the users of your app. Fill in the functions, notifications do not work before.

// #if email
import type { Email } from './notifications/email.js'

// #endif
const missing = (name: string): never => {
  throw new Error(`Notifications do not know your users yet: write ${name} in sedim/notification-users.ts`)
}

export const notificationUsers = {
  /** The id of the signed-in user, or null. Take it from your checked session, never from a plain header or the body. */
  getUserId: async (_request: Request): Promise<string | null> => missing('getUserId'),
  // #if email

  /** Null if the account is gone, or if you do not want to write to this address. */
  findUserById: async (_id: string): Promise<{ email: string } | null> => missing('findUserById'),

  /** Has to throw if your email service did not take it. */
  sendEmail: async (_email: Email): Promise<unknown> => missing('sendEmail'),
  // #endif
  // #if push

  /** The id of the session of this request. Push stops when it ends, so nobody reads on after signing out. */
  sessionOf: async (_request: Request): Promise<string | null> => missing('sessionOf'),

  /** Is this session still signed in, and does it belong to this user? */
  isLive: async (_sessionId: string, _userId: string): Promise<boolean> => missing('isLive'),
  // #endif
}
