// src/app/notifications/page.tsx

import { redirect } from 'next/navigation'
// #if sedim-auth
import { getSession } from '@/sedim/auth/adapters/framework/nextjs'
import { authConfig } from '@/sedim/auth/config'
// #endif
// #if own-users
import { headers } from 'next/headers'
import { notificationUsers } from '@/sedim/notification-users'
// #endif
import { Notifications } from '@/sedim/notifications/ui/Notifications'
// #if styled
import '@/sedim/notifications/ui/notifications.css'
// #endif

export default async function NotificationsPage() {
  // #if sedim-auth
  if (!(await getSession(authConfig))) redirect('/login')
  // #endif
  // #if own-users
  const request = new Request('http://localhost', { headers: new Headers(await headers()) })
  if (!(await notificationUsers.getUserId(request))) redirect('/login')
  // #endif
  return (
    <main>
      <Notifications />
    </main>
  )
}
