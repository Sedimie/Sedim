// src/app/uploads/page.tsx

import { redirect } from 'next/navigation'
// #if sedim-auth
import { getSession } from '@/sedim/auth/adapters/framework/nextjs'
import { authConfig } from '@/sedim/auth/config'
// #endif
// #if own-users
import { headers } from 'next/headers'
import { uploadUsers } from '@/sedim/upload-users'
// #endif
import { Uploads } from '@/sedim/uploads/ui/Uploads'
// #if styled
import '@/sedim/uploads/ui/uploads.css'
// #endif

export default async function UploadsPage() {
  // #if sedim-auth
  if (!(await getSession(authConfig))) redirect('/login')
  // #endif
  // #if own-users
  const request = new Request('http://localhost', { headers: new Headers(await headers()) })
  if (!(await uploadUsers.getUserId(request))) redirect('/login')
  // #endif
  return (
    <main>
      <Uploads />
    </main>
  )
}
