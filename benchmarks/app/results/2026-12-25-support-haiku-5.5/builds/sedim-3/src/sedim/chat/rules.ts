// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { eq } from 'drizzle-orm'
import { db } from '../../db'
import { profiles } from '../../db/schema'
import { isTeamEmail } from '../../team'
import { ChatError, type ChatRules } from './service'

/** A payment card number: 13 to 19 digits, with single spaces or dashes allowed between them. */
const CARD_NUMBER = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g

const MAX_MESSAGE = 1000

export const chatRules: ChatRules = {
  nameOf: async ({ id }) => {
    const [row] = await db.select({ name: profiles.name }).from(profiles).where(eq(profiles.userId, String(id)))
    return row?.name ?? ''
  },

  limits: { messageLength: MAX_MESSAGE },

  // Team members may talk to everyone. Guests may talk only to team members.
  mayTalk: (me, other) => isTeamEmail(me.email) || isTeamEmail(other.email),

  // Only the owner adds and removes people. Owners do not delete other people's messages.
  ownersDelete: false,

  // Blocking is not part of the product.
  blocking: false,

  // Runs for new messages and for edits. The stored text is what this returns.
  beforeSend: ({ body }) => {
    const redacted = body.replace(CARD_NUMBER, '[card removed]')
    if ([...redacted].length > MAX_MESSAGE) throw new ChatError(413, 'too-long')
    return redacted
  },
}
