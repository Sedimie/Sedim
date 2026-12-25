import { afterEach, expect, it } from 'vitest'
import { sendEmail } from '../core/email-transport'

const key = Symbol.for('@vercel/request-context')
const shared = globalThis as Record<symbol, unknown>
afterEach(() => void delete shared[key])

it('asks Vercel to wait for an email that is still being sent, also if it fails', async () => {
  const waiting: Promise<unknown>[] = []
  shared[key] = { get: () => ({ waitUntil: (work: Promise<unknown>) => waiting.push(work) }) }
  const send = async () => {
    throw new Error('no connection')
  }
  await expect(sendEmail({ to: 'a@b.io', subject: '', html: '', text: '' }, { transport: 'custom', send })).rejects.toThrow('no connection')
  expect(waiting).toHaveLength(1)
  await expect(waiting[0]).resolves.toBeUndefined()
})
