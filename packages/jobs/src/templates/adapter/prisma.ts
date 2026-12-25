// src/sedim/jobs-adapter.ts
// Connects background jobs to your database. Edit the import if your Prisma client lives somewhere else.

import { prisma } from '../lib/prisma.js'

export const jobsClient = prisma
