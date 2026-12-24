// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { ChatRules } from './service'

const companyOf = (email: string) => email.slice(email.lastIndexOf('@') + 1)

export const chatRules: ChatRules = {
  // People delete only their own messages, group owners included.
  ownersDelete: false,
  // The product has no blocking between colleagues.
  blocking: false,
  // People only reach others with the same email domain. If your users belong to an organisation, compare that instead.
  mayTalk: (me, other) => companyOf(me.email) === companyOf(other.email),
}
