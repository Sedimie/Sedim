// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { AuthRules } from './adapters/framework/framework-config.js'

export const authRules: AuthRules = {
  // #if totp
  // true: turning on 2FA answers 400 `email-unverified` until the person has confirmed their email address.
  // Set it to false if your product has no such step. The risk is described in AGENTS.md.
  confirmEmailBefore2fa: true,
  // #endif
}
