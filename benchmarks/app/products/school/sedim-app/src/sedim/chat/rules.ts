import { profileOf } from '../../school'
import type { ChatRules } from './service'

const blocked = new Set((process.env['BLOCKED_WORDS'] ?? '').toLowerCase().split(',').map(word => word.trim()).filter(Boolean))

export const chatRules: ChatRules = {
  limits: { messageLength: 500 },
  nameOf: async ({ id }) => (await profileOf(id))?.name ?? 'User',
  mayTalk: async (me, other) => {
    const [a, b] = await Promise.all([profileOf(me.id), profileOf(other.id)])
    return !!a && !!b && (a.classId === null || b.classId === null || a.classId === b.classId)
  },
  beforeSend: ({ body }) => body.replace(/[\p{L}\p{N}]+/gu, word => (blocked.has(word.toLowerCase()) ? '***' : word)),
}
