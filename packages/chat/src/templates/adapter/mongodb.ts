// src/sedim/chat-adapter.ts
// Connects chat to your database.

import { createChatDb } from './chat/db.js'
import { mongo } from './mongo.js'

export const chatDb = createChatDb(mongo)
