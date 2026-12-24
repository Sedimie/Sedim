import { eq } from 'drizzle-orm'
import { ChatError, type ChatRules } from './service'
import { db } from '../../db'
import { profiles } from '../../db/schema'
async function profile(id: string) { return (await db.select().from(profiles).where(eq(profiles.userId, id)).limit(1))[0] }
export const chatRules: ChatRules = {
  limits: { messageLength: 500 },
  ownersDelete: false,
  nameOf: async ({ id }) => (await profile(id))?.name ?? '',
  mayTalk: async (me, other) => {
    const [a, b] = await Promise.all([profile(me.id), profile(other.id)])
    return !!a && !!b && (a.role === 'teacher' || b.role === 'teacher' || (!!a.classId && a.classId === b.classId))
  },
  beforeSend: ({ body }) => {
    if (!body.length || body.length > 500) throw new ChatError(400, 'message-length')
    for (const word of (process.env['BLOCKED_WORDS'] ?? '').split(',').map(w => w.trim()).filter(Boolean)) {
      const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      body = body.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'giu'), '***')
    }
    return body
  },
}
