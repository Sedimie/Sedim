// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { eq, inArray } from 'drizzle-orm'
import { db } from '../../db/index'
import { listings, profiles } from '../../db/schema'
import { hasLink, hideEmails } from '../../text'
import { ChatError, type ChatRules } from './service'

const MAX_CHARACTERS = 2000

export const chatRules: ChatRules = {
  nameOf: async ({ id }) => {
    const [profile] = await db.select().from(profiles).where(eq(profiles.userId, id))
    return profile?.displayName ?? 'User' // never the email address
  },
  // people delete only their own messages
  ownersDelete: false,
  // one of the two must have put up a listing, sold or not
  mayTalk: async (me, other) => {
    const found = await db.select({ id: listings.id }).from(listings).where(inArray(listings.sellerId, [me.id, other.id])).limit(1)
    return found.length > 0
  },
  beforeSend: ({ body }) => {
    // counted here, because the built-in limit counts an emoji as two
    if ([...body].length > MAX_CHARACTERS) throw new ChatError(413, 'too-long')
    if (hasLink(body)) throw new ChatError(403, 'no-links')
    return hideEmails(body)
  },
}
