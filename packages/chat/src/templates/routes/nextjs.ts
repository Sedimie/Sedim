// src/app/api/chat/[...all]/route.ts
// All chat routes. Next.js needs this exact path.

import { chatHandler } from '@/sedim/chat/config'

export const dynamic = 'force-dynamic'
// Where functions have a time limit, a stream ends when it is reached and the browser opens a new one.
export const maxDuration = 300

export { chatHandler as GET, chatHandler as POST, chatHandler as PATCH, chatHandler as DELETE }
