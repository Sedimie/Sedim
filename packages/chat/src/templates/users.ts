// src/sedim/chat-users.ts
// Connects chat to the users of your app. Fill in the three functions, chat does not work before.

import type { ChatPerson } from './chat/service.js'

const missing = (name: string): never => {
  throw new Error(`Chat does not know your users yet: write ${name} in sedim/chat-users.ts`)
}

export const chatUsers = {
  /** The id of the signed-in user, or null. Take it from your checked session, never from a plain header or the body. */
  getUserId: async (_request: Request): Promise<string | null> => missing('getUserId'),

  /** Return { id, name, email }. Others only see the name. */
  findUserById: async (_id: string): Promise<ChatPerson | null> => missing('findUserById'),

  /** `email` is in lower case. */
  findUserByEmail: async (_email: string): Promise<ChatPerson | null> => missing('findUserByEmail'),
}
