// src/sedim/upload-users.ts
// Connects uploads to the users of your app. Fill in the function, uploads do not work before.

export const uploadUsers = {
  /** The id of the signed-in user, or null. Take it from your checked session, never from a plain header or the body. */
  getUserId: async (_request: Request): Promise<string | null> => {
    throw new Error('Uploads do not know your users yet: write getUserId in sedim/upload-users.ts')
  },
}
