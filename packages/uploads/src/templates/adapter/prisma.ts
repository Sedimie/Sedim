// src/sedim/uploads-adapter.ts
// Connects uploads to your database. Edit the first import if your Prisma client lives somewhere else.

import { prisma } from '../lib/prisma.js'
import { createUploadsDb } from './uploads/db.js'

export const uploadsDb = createUploadsDb(prisma)
