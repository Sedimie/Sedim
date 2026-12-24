import { eq, inArray } from 'drizzle-orm'
import { db } from '../../db'
import { listings, profiles } from '../../db/schema'
import { ChatError, type ChatRules } from './service'

export const chatRules: ChatRules = {
  limits: { messageLength: 2000 },
  nameOf: async ({ id }) => (await db.select().from(profiles).where(eq(profiles.userId, id)))[0]?.displayName ?? 'User',
  mayTalk: async (me, other) => (await db.select().from(listings).where(inArray(listings.sellerId, [me.id, other.id])).limit(1)).length > 0,
  beforeSend: ({ body }) => {
    if (/https?:\/\//i.test(body)) throw new ChatError(403, 'no-links')
    return body.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email hidden]')
  },
}
