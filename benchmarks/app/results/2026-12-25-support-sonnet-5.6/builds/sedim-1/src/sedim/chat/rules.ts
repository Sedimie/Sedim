// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { removeCards } from '../../product/cards'
import { nameOf } from '../../product/profiles'
import { isTeam } from '../../product/team'
import type { ChatRules } from './service'

export const chatRules: ChatRules = {
  nameOf: ({ id }) => nameOf(id),
  mayTalk: (me, other) => isTeam(me.email) || isTeam(other.email),
  beforeSend: ({ body }) => removeCards(body),
  limits: { messageLength: 1000 },
  // people delete only their own messages
  ownersDelete: false,
  // blocking would stop the team from reaching people, and the product does not have it
  blocking: false,
}
