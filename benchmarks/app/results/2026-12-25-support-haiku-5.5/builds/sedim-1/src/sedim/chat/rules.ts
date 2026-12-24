// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { ChatRules } from './service'
import { nameOf, isTeam } from '../../profiles'
import { redactCards } from '../../cards'

export const chatRules: ChatRules = {
  // Team members talk to everyone. Guests talk only to team members.
  mayTalk: (me, other) => isTeam(me.email) || isTeam(other.email),

  // Names come from the profile written at signup.
  nameOf: async ({ id }) => (await nameOf(id)) ?? '',

  // Messages are 1 to 1,000 characters, counted before redaction.
  limits: { messageLength: 1000, members: 256, sendsPerMinute: 60, invitesPerHour: 100 },

  // Runs for new messages and for edits: card numbers never reach storage.
  beforeSend: ({ body }) => redactCards(body),
}
