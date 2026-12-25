// src/sedim/notifications-adapter.ts
// Connects notifications to your database.

import { createNotificationsDb } from './notifications/db.js'
import { mongo } from './mongo.js'

export const notificationsDb = createNotificationsDb(mongo)
