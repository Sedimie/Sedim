// src/sedim/notifications-adapter.ts
// Connects notifications to your database. The import path was detected: check that it points to your Drizzle `db`.

// #if sqlite
import { sql } from 'drizzle-orm'
// #endif
import { db } from '{{DB_INSTANCE_IMPORT}}'
import { createNotificationsDb } from './notifications/db.js'

// #if sqlite
// Lets SQLite read while it writes, and write faster. The file keeps the setting.
// Hosted databases may refuse it, and do not need it.
const enableWal = async () => db.get(sql`PRAGMA journal_mode = WAL`)
enableWal().catch(() => {})

// #endif
export const notificationsDb = createNotificationsDb(db)
