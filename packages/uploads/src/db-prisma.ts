// src/sedim/uploads/db.ts
// The queries of uploads, written with Prisma.

import type { UploadedFile, UploadsDb } from './types.js'

interface Model {
  create(args: { data: object }): Promise<unknown>
  findUnique(args: { where: { id: string } }): Promise<unknown>
  findMany(args: { where: object; orderBy?: object; take?: number }): Promise<unknown>
  count(args: { where: object }): Promise<number>
  aggregate(args: { where: object; _sum: { size: true } }): Promise<{ _sum: { size: number | null } }>
  updateMany(args: { where: object; data: object }): Promise<unknown>
  deleteMany(args: { where: object }): Promise<unknown>
}

export function createUploadsDb(client: object): UploadsDb {
  // your client is typed by your own schema, so its model is narrowed here once
  const { uploadFile: files } = client as { uploadFile: Model }

  return {
    async add(file) {
      await files.create({ data: file })
    },
    find: async id => (await files.findUnique({ where: { id } })) as UploadedFile | null,
    async list(ownerId, limit, { kind, before }) {
      const older = before && { OR: [{ createdAt: { lt: before.createdAt } }, { createdAt: before.createdAt, id: { lt: before.id } }] }
      const where = { ownerId, state: 'ready', ...(kind !== undefined && { kind }), ...older }
      return (await files.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit })) as UploadedFile[]
    },
    async usage(ownerId) {
      const [all, kept] = await Promise.all([files.count({ where: { ownerId } }), files.aggregate({ where: { ownerId, state: { not: 'removed' } }, _sum: { size: true } })])
      return { files: all, bytes: kept._sum.size ?? 0 }
    },
    async finish(id) {
      await files.updateMany({ where: { id, state: 'pending' }, data: { state: 'ready' } })
    },
    async discard(which) {
      const where = 'unfinishedBefore' in which ? { state: 'pending', createdAt: { lt: which.unfinishedBefore } } : { ...which, state: { not: 'removed' } }
      await files.updateMany({ where, data: { state: 'removed', name: '' } })
    },
    async listRemoved(which) {
      const args = 'ownerId' in which ? { where: { ownerId: which.ownerId, state: 'removed' } } : { where: { state: 'removed', createdAt: { lt: which.createdBefore } }, take: which.limit }
      return (await files.findMany(args)) as UploadedFile[]
    },
    async delete(id) {
      await files.deleteMany({ where: { id } })
    },
  }
}
