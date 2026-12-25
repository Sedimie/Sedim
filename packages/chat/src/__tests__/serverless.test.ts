import { afterEach, expect, it } from 'vitest'
import { makeApp, makeDb } from './setup'

const key = Symbol.for('@vercel/request-context')
const shared = globalThis as Record<symbol, unknown>
afterEach(() => void delete shared[key])

it('asks Vercel to wait for afterSend, which runs after the answer', async () => {
  const waiting: Promise<unknown>[] = []
  shared[key] = { get: () => ({ waitUntil: (work: Promise<unknown>) => waiting.push(work) }) }
  let done = false
  const app = makeApp(await makeDb('sqlite'), {
    rules: {
      afterSend: async () => {
        await new Promise(resolve => setTimeout(resolve, 50))
        done = true
      },
    },
  })
  const chat = await app.start('ann', ['ben'])
  expect((await app.send('ann', chat.id, 'hello')).status).toBe(200)
  expect(done).toBe(false)
  await Promise.all(waiting)
  expect(done).toBe(true)
})
