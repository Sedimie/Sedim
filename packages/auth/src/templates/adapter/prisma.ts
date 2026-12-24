// src/sedim/auth-adapter.ts
// ── Auth database adapter ─────────────────────────────────────
// Wires your Prisma client to the auth module.
// Edit the first import if your Prisma client lives somewhere else.

import { prisma } from '../lib/prisma.js'
import { createPrismaAdapter } from './auth/adapters/prisma.js'

export const dbAdapter = createPrismaAdapter(prisma)
