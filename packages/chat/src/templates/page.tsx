// src/app/chat/page.tsx

import { redirect } from 'next/navigation'
// #if sedim-auth
import { getSession } from '@/sedim/auth/adapters/framework/nextjs'
import { authConfig } from '@/sedim/auth/config'
// #endif
// #if own-users
import { headers } from 'next/headers'
import { chatUsers } from '@/sedim/chat-users'
// #endif
import { Chat } from '@/sedim/chat/ui/Chat'
// #if styled | themed
import '@/sedim/chat/ui/chat.css'
// #endif
// #if themed
import '@/sedim/auth/ui/tokens.css'
import '@/sedim/chat/ui/chat-theme.css'
// #endif

export default async function ChatPage() {
  // #if sedim-auth
  if (!(await getSession(authConfig))) redirect('/login')
  // #endif
  // #if own-users
  const request = new Request('http://localhost', { headers: new Headers(await headers()) })
  if (!(await chatUsers.getUserId(request))) redirect('/login')
  // #endif
  return (
    <main style={{ height: '100dvh' }}>
      <Chat />
    </main>
  )
}
