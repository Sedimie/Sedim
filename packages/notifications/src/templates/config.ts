// src/sedim/notifications/config.ts
// Connects notifications to your users, your emails and your database. What people hear about is in kinds.ts.

// #if sedim-auth
import { resolveConfig } from '../auth/adapters/framework/framework-config.js'
import { validateRequest } from '../auth/adapters/framework/operations.js'
import { authConfig } from '../auth/config.js'
// #if email
import { sendEmail } from '../auth/core/email-transport.js'
// #endif
// #endif
// #if own-users
import { notificationUsers } from '../notification-users.js'
// #endif
import { notificationsDb } from '../notifications-adapter.js'
import { createNotificationsHandler } from './handler.js'
import { appKinds } from './kinds.js'
import { linkedKinds } from './links.js'
// #if email | push
import { queue } from './links.js'
// #endif
// #if push
import { createPush } from './push.js'
// #endif
import { createNotifications } from './service.js'
// #if sedim-auth

const auth = resolveConfig(authConfig)
export const secret = auth.secret
const siteUrl = auth.appUrl

function readCookie(request: Request, name: string): string | null {
  const pair = request.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find(part => part.startsWith(`${name}=`))
  return pair ? decodeURIComponent(pair.slice(name.length + 1)) : null
}
const signedIn = (request: Request) => validateRequest(auth.db, readCookie(request, auth.cookieName))
// #if push

/** Push stops when the session that turned it on ends. */
async function isLive(sessionId: string, userId: string): Promise<boolean> {
  const session = await auth.db.findSession(sessionId)
  return session?.userId === userId && session.expiresAt > new Date()
}
// #endif
// #endif
// #if own-users

export const secret = process.env['NOTIFICATIONS_SECRET']!
const siteUrl = process.env['APP_URL'] || 'http://localhost:3000'
// #endif

/** Must be the path where the routes are mounted. */
const basePath = '{{API_BASE_PATH}}'

export const notifications = createNotifications({
  db: notificationsDb,
  kinds: { ...linkedKinds, ...appKinds },
  secret,
  siteUrl,
  basePath,
  // #if email
  // #if sedim-auth
  findUserById: id => auth.db.findUserById(id),
  // the way auth sends its emails: with the SMTP_* env vars, or with sendEmail in auth/rules.ts
  sendEmail: mail => {
    const { queue: _, ...transport } = auth.email
    return sendEmail(mail, transport)
  },
  // #endif
  // #if own-users
  findUserById: notificationUsers.findUserById,
  sendEmail: notificationUsers.sendEmail,
  // #endif
  // #endif
  // #if push
  // #if sedim-auth
  push: createPush({ db: notificationsDb, secret, siteUrl, sessionOf: async request => (await signedIn(request))?.session.id ?? null, isLive }),
  // #endif
  // #if own-users
  push: createPush({ db: notificationsDb, secret, siteUrl, sessionOf: notificationUsers.sessionOf, isLive: notificationUsers.isLive }),
  // #endif
  // #endif
  // #if email | push
  // in tests the app sends by itself, because another app on the same database could take the job
  queue: process.env['SEDIM_TEST_OUTBOX'] ? undefined : queue,
  // #endif
})

export const notificationsHandler = createNotificationsHandler({
  notifications,
  basePath,
  // #if sedim-auth
  getUserId: async request => (await signedIn(request))?.user.id ?? null,
  // #endif
  // #if own-users
  getUserId: notificationUsers.getUserId,
  // #endif
})
