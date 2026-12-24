// src/lib/prisma.ts
// One Prisma client for the whole app. Reused on hot reload, so dev does not run out of connections.
import { PrismaClient } from '@prisma/client'

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient }

export const prisma = globalForPrisma.prisma ?? new PrismaClient()

if (process.env['NODE_ENV'] !== 'production') globalForPrisma.prisma = prisma
