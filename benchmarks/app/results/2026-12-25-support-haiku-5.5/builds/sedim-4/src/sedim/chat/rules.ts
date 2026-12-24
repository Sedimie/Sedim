// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { ChatRules } from './service'
import { isTeamEmail, profileName } from '../../team'

// 13 to 19 digits, with a space or a dash allowed between any two of them. Longer digit runs are left alone.
const CARD_NUMBER = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g

export const chatRules: ChatRules = {
  nameOf: ({ id }) => profileName(String(id)),

  limits: { messageLength: 1000, members: 256, sendsPerMinute: 60, invitesPerHour: 100 },

  // The spec only lets people edit and delete their own messages, and has no blocking.
  ownersDelete: false,
  blocking: false,

  // Team members talk to everyone. Guests talk only to team members.
  mayTalk: (me, other) => isTeamEmail(me.email) || isTeamEmail(other.email),

  // Runs for new messages and for edits.
  beforeSend: ({ body }) => body.replace(CARD_NUMBER, '[card removed]'),
}
