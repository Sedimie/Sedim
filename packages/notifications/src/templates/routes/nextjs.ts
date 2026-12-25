// src/app/api/notifications/[[...all]]/route.ts
// All routes of notifications. Next.js needs this exact path.

import { notificationsHandler } from '@/sedim/notifications/config'

export const dynamic = 'force-dynamic'

export { notificationsHandler as GET, notificationsHandler as POST }
