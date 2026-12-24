// src/app/chat/page.tsx

import { redirect } from 'next/navigation'
import { getSession } from '@/sedim/auth/adapters/framework/nextjs'
import { authConfig } from '@/sedim/auth/config'
import { Chat } from '@/sedim/chat/ui/Chat'
// #if styled
import '@/sedim/chat/ui/chat.css'
// #endif

export default async function ChatPage() {
  if (!(await getSession(authConfig))) redirect('/login')
  return (
    <main style={{ height: '100dvh' }}>
      <Chat />
    </main>
  )
}
