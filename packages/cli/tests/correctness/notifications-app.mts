// What the test app gets for the module notifications: kinds of its own, and a route that sends them.
export function notificationsApp(hasAuth: boolean): Record<string, string> {
  return {
    'src/sedim/notifications/kinds.ts': `import type { Kinds } from './service'

export const appKinds = {
  note: { label: 'Notes', required: true },
  quiet: { label: 'Quiet ones' },
} satisfies Kinds
`,
    'src/notifications-routes.ts': `import { Router } from 'express'
import { notifications } from './sedim/notifications'

export const notificationsTestRoutes = Router()
notificationsTestRoutes.post('/', async (req, res) => {
  const { kind, to, ref } = req.body
  // the address comes first in the email, so the tests of auth do not take the token at the end of it for theirs
  await notifications.send(kind as 'note', { to, title: ref, body: 'https://example.com/', url: '/' + ref, key: ref })
  res.json({ ok: true })
})
`,
    ...(!hasAuth && {
      'src/sedim/notification-users.ts': `import { rename, writeFile } from 'node:fs/promises'
import type { Email } from './notifications/email'

export const notificationUsers = {
  getUserId: async (request: Request) => request.headers.get('x-user'),
  findUserById: async (id: string) => ({ email: id + '@example.com' }),
  sendEmail: async (email: Email) => {
    const file = \`\${process.env.SEDIM_TEST_OUTBOX}/\${Date.now()}-\${crypto.randomUUID()}\`
    await writeFile(file, JSON.stringify(email))
    await rename(file, file + '.json')
  },
  sessionOf: async (request: Request) => request.headers.get('x-user'),
  isLive: async (sessionId: string, userId: string) => sessionId === userId,
}
`,
    }),
  }
}
