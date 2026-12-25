// src/sedim/notifications/kinds.ts
// What your app tells people about. This is the only file here you need to change. Recipes are in AGENTS.md.

import type { Kinds } from './service.js'

export const appKinds = {
  // comment: { label: 'Comments on your posts' },
  // 'weekly-news': { label: 'Weekly news', channels: ['email'], off: ['email'] },
  // 'payment-failed': { label: 'Failed payments', required: true },
} satisfies Kinds
