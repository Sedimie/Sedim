// src/sedim/chat-adapter.ts
// Connects chat to your database. The import path was detected: check that it points to your Drizzle `db`.

import { sql } from 'drizzle-orm'
import { db } from '../db/index'
import { createChatDb } from './chat/db'

// Lets SQLite read while it writes, which makes chat about three times as fast. The file keeps the setting.
// Hosted databases may refuse it, and do not need it.
const enableWal = async () => db.get(sql`PRAGMA journal_mode = WAL`)
enableWal().catch(() => {})

export const chatDb = createChatDb(db)
