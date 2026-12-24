// src/sedim/chat-adapter.ts
// Connects chat to your database. The import path was detected: check that it points to your Drizzle `db`.

import { db } from '../db/index'
import { createChatDb } from './chat/db'

export const chatDb = createChatDb(db)
