import { ChatError, type ChatRules } from './service'
import { db } from '../../db'
import { listings, profiles } from '../../db/schema'
import { eq, or } from 'drizzle-orm'

export const chatRules: ChatRules = {
  limits: { messageLength: 2000 },
  ownersDelete: false,
  nameOf: async ({ id }) => (await db.select().from(profiles).where(eq(profiles.userId, id)).limit(1))[0]?.displayName ?? '',
  mayTalk: async (me, other) => (await db.select({ id: listings.id }).from(listings).where(or(eq(listings.sellerId, me.id), eq(listings.sellerId, other.id))).limit(1)).length > 0,
  beforeSend: ({ body }) => {
    if (/https?:\/\//i.test(body)) throw new ChatError(400, 'links-not-allowed')
    return body.replace(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+/gi, '[email hidden]')
  },
}
