// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { eq } from 'drizzle-orm'
import { db } from '../../db'
import { profiles } from '../../db/schema'
import { isTeam } from '../../team'
import { ChatError, type ChatRules } from './service'

// A payment card number: 13 to 19 digits, optionally separated by single spaces or dashes.
const CARD_NUMBER = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g
const MAX_MESSAGE = 1000

export const chatRules: ChatRules = {
  // The name stored at signup.
  nameOf: async ({ id }) => {
    const [row] = await db.select().from(profiles).where(eq(profiles.userId, String(id)))
    return row?.name ?? 'Member'
  },

  // Messages have 1 to 1,000 characters.
  limits: { messageLength: MAX_MESSAGE, members: 256, sendsPerMinute: 60, invitesPerHour: 100 },

  // Only the owner of a group removes people, and nobody deletes another person's message.
  ownersDelete: false,

  // The app has no blocking feature.
  blocking: false,

  // Team members may talk to and add everyone. Guests may only talk to and add team members.
  mayTalk: (me, other) => isTeam(me.email) || isTeam(other.email),

  // Card numbers are replaced before a message is stored, on send and on edit.
  beforeSend: ({ body }) => {
    const redacted = body.replace(CARD_NUMBER, '[card removed]')
    if (Array.from(redacted).length > MAX_MESSAGE) throw new ChatError(413, 'message-too-long')
    return redacted
  },
}
