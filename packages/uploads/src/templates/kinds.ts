// src/sedim/uploads/kinds.ts
// What people can upload, and who may see it. This is the only file here you need to change. Recipes are in AGENTS.md.

import type { Kinds, Limits } from './service.js'

export const uploadKinds = {
  // private: only the person who uploaded it can read it
  file: { maxBytes: 10 * 1024 * 1024 },
  // avatar: { maxBytes: 2 * 1024 * 1024, types: ['image/png', 'image/jpeg', 'image/webp'], canRead: () => true },
} satisfies Kinds

/** What one person can have in total. */
export const limitsOf = async (_userId: string): Promise<Limits> => ({ files: 1000, bytes: 1024 ** 3 })
