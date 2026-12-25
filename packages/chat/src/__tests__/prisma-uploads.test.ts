import { expect, it } from 'vitest'
import { createChatDb } from '../db-prisma'

const DAY = 86_400_000
type Row = Record<string, unknown>

/** Only the filters listUploads uses. */
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return (want as Row[]).some(w => matches(row, w))
    const { lt, gt, in: list } = (want ?? {}) as { lt?: Date; gt?: Date; in?: unknown[] }
    if (list) return list.includes(row[key])
    if (lt) return (row[key] as Date) < lt
    if (gt) return (row[key] as Date) > gt
    return row[key] === want
  })
}
const table = (rows: Row[]) => ({ findMany: async ({ where }: { where: Row }) => rows.filter(r => matches(r, where)) })

it('with Prisma, finds uploads that were never sent, and no sent ones', async () => {
  const now = Date.now()
  const file = (id: string, messageId: string | null, days: number) => ({ id, messageId, uploaderId: 'ann', createdAt: new Date(now - days * DAY) })
  const db = createChatDb({
    chatFile: table([file('new', null, 0), file('unsent', null, 2), file('old unsent', null, 90), file('sent', 'm1', 2), file('failed', 'gone', 2)]),
    chatMessage: table([{ id: 'm1' }]),
  })
  const ids = async (before?: Date) => (await db.listUploads('ann', before)).map(f => f.id)
  expect(await ids(new Date(now - DAY))).toEqual(['unsent', 'old unsent', 'failed'])
  expect(await ids()).toHaveLength(5)
})
