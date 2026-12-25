// src/sedim/notifications/jobs.ts
// The background jobs that send emails and pushes.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { notifications, secret } from './config.js'
import { needSecret, type Task } from './service.js'

// Finished jobs are kept for some days, and what people wrote to each other must not be readable there
const cipherKey = () => createHmac('sha256', needSecret(secret)).update('sedim-queued-notification-v1').digest()

export function sealTask(task: Task, key: string): { sealed: string } {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', cipherKey(), nonce)
  const text = Buffer.concat([cipher.update(JSON.stringify([task, key]), 'utf8'), cipher.final()])
  return { sealed: Buffer.concat([nonce, cipher.getAuthTag(), text]).toString('base64url') }
}

export async function runTask({ sealed }: { sealed: string }): Promise<void> {
  const bytes = Buffer.from(sealed, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', cipherKey(), bytes.subarray(0, 12), { authTagLength: 16 })
  decipher.setAuthTag(bytes.subarray(12, 28))
  const [task, key] = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')) as [Task, string]
  await notifications.deliver(task, key)
}
