// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { removeCards } from '../../cards'
import { findName } from '../../profiles'
import { isTeam } from '../../team'
import type { ChatRules } from './service'

export const chatRules: ChatRules = {
  nameOf: async ({ id }) => (await findName(id)) ?? 'Unknown',
  limits: { messageLength: 1000 },
  // People delete only their own messages.
  ownersDelete: false,
  blocking: false,
  // Team members reach everyone. Guests reach only the team.
  mayTalk: (me, other) => isTeam(me.email) || isTeam(other.email),
  beforeSend: ({ body }) => removeCards(body),
}
