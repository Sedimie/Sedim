// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { ChatRules } from './service'
import { censor, mayTalkProfiles, profileOf } from '../../access'

export const chatRules: ChatRules = {
  nameOf: async ({ id }) => (await profileOf(id))?.name ?? '',

  // 1 to 500 characters per message. The defaults stay for the rest.
  limits: { messageLength: 500 },

  // Everybody edits and deletes only their own messages.
  ownersDelete: false,

  // Teachers reach everybody. Students reach teachers and students of their own class, nobody else.
  mayTalk: async (me, other) => {
    const a = await profileOf(me.id)
    const b = await profileOf(other.id)
    return !!a && !!b && mayTalkProfiles(a, b)
  },

  // Whole words from BLOCKED_WORDS become ***, for new and edited messages.
  beforeSend: ({ body }) => censor(body),
}
