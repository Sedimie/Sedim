// src/sedim/chat-adapter.ts
// Connects chat to your database. The import path was detected: check that it points to your Drizzle `db`.

import { db } from '{{DB_INSTANCE_IMPORT}}'
import { createChatDb } from './chat/db.js'

export const chatDb = createChatDb(db)
