// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { removeCards } from '../../cards'
import { nameOfUser } from '../../profiles'
import { isTeam } from '../../team'
import type { ChatRules } from './service'

export const chatRules: ChatRules = {
  nameOf: async ({ id }) => nameOfUser(id),
  // team members reach everyone, guests reach team members only
  mayTalk: (me, other) => isTeam(me.email) || isTeam(other.email),
  beforeSend: ({ body }) => removeCards(body),
  limits: { messageLength: 1000 },
  ownersDelete: false, // people delete their own messages only
  blocking: false,
}
