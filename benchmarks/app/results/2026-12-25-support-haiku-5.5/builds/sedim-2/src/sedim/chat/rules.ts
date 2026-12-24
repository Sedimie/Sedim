// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { eq } from 'drizzle-orm'
import { db } from '../../db'
import { profiles } from '../../db/schema'
import { isTeamEmail } from '../../team'
import type { ChatRules } from './service'

/**
 * A payment card number: 13 to 19 digits, optionally with one space or dash between digits.
 * The lookbehind and lookahead stop a longer run of digits from being cut into pieces.
 */
const CARD_NUMBER = /(?<!\d[ -]?)\d(?:[ -]?\d){12,18}(?![ -]?\d)/g

export const chatRules: ChatRules = {
  nameOf: async ({ id }) => {
    const [row] = await db.select().from(profiles).where(eq(profiles.userId, String(id)))
    return row?.name ?? 'Unknown'
  },

  // Message length is 1 to 1,000 characters, counted on what people type.
  limits: { messageLength: 1000, members: 256, sendsPerMinute: 60, invitesPerHour: 100 },

  // Team members may talk to anyone. Guests may talk only to team members.
  mayTalk: (me, other) => isTeamEmail(me.email) || isTeamEmail(other.email),

  // Only the author may delete a message, so group owners do not get that right.
  ownersDelete: false,

  // The spec has no blocking feature, so it is off.
  blocking: false,

  // Runs for new messages and edits, so card numbers never reach the database.
  beforeSend: ({ body }) => body.replace(CARD_NUMBER, '[card removed]'),
}
