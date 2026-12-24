// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { eq } from 'drizzle-orm'
import { ChatError, type ChatRules } from './service'
import { db } from '../../db/index'
import { listings, profiles } from '../../db/schema'

const LINK = /https?:\/\//i
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

/** True when the user has ever put up a listing, sold or not. */
async function hasListed(userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: listings.id })
    .from(listings)
    .where(eq(listings.sellerId, userId))
    .limit(1)
  return rows.length > 0
}

export const chatRules: ChatRules = {
  // Kram: a message has at most 2,000 characters. The other limits keep Sedim's defaults.
  limits: { messageLength: 2000, members: 256, sendsPerMinute: 60, invitesPerHour: 100 },

  nameOf: async ({ id }) => {
    const [profile] = await db
      .select({ displayName: profiles.displayName })
      .from(profiles)
      .where(eq(profiles.userId, id))
      .limit(1)
    return profile?.displayName ?? 'Member'
  },

  // People may only get in touch when at least one of them has ever put up a listing.
  mayTalk: async (me, other) => (await hasListed(me.id)) || (await hasListed(other.id)),

  // Deals stay on Kram: no links, and no email addresses. Runs for new messages and edits.
  beforeSend: ({ body }) => {
    if (LINK.test(body)) throw new ChatError(400, 'no-links')
    return body.replace(EMAIL, '[email hidden]')
  },
}
