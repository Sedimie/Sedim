// src/sedim/chat/rules.ts
// What people may do in your chat. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { ChatRules } from './service.js'

// #if separate-companies
const companyOf = (email: string) => email.slice(email.lastIndexOf('@') + 1)
// #endif

export const chatRules: ChatRules = {
  // #if separate-companies
  // People only reach others with the same email domain. If your users belong to an organisation, compare that instead.
  mayTalk: (me, other) => companyOf(me.email) === companyOf(other.email),
  // #endif
}
