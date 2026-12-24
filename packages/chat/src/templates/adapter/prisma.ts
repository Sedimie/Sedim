// src/sedim/chat-adapter.ts
// Connects chat to your database. Edit the first import if your Prisma client lives somewhere else.

import { prisma } from '../lib/prisma.js'
import { createChatDb } from './chat/db.js'

export const chatDb = createChatDb(prisma)
