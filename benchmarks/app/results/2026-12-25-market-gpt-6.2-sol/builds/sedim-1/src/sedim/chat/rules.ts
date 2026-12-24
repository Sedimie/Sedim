import { eq, inArray } from 'drizzle-orm'
import { db } from '../../db'
import { listings, profiles } from '../../db/schema'
import { ChatError, type ChatRules } from './service'

const emailAddress = /(?:"(?:[^"\\\r\n]|\\.)+"|[\p{L}\p{N}!#$%&'*+/=?^_`{|}~-]+(?:\.[\p{L}\p{N}!#$%&'*+/=?^_`{|}~-]+)*)@(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?/gu

export const chatRules: ChatRules = {
  async nameOf({ id }) {
    const [profile] = await db.select({ name: profiles.displayName })
      .from(profiles).where(eq(profiles.userId, id))
    return profile.name
  },
  async mayTalk(me, other) {
    const [listing] = await db.select({ id: listings.id }).from(listings)
      .where(inArray(listings.sellerId, [me.id, other.id])).limit(1)
    return Boolean(listing)
  },
  limits: { messageLength: 2000 },
  ownersDelete: false,
  beforeSend({ body }) {
    if (/https?:\/\//i.test(body)) throw new ChatError(400, 'links-forbidden')
    return body.replace(emailAddress, '[email hidden]')
  },
}
