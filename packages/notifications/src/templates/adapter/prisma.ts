// src/sedim/notifications-adapter.ts
// Connects notifications to your database. Edit the first import if your Prisma client lives somewhere else.

import { prisma } from '../lib/prisma.js'
import { createNotificationsDb } from './notifications/db.js'

export const notificationsDb = createNotificationsDb(prisma)
