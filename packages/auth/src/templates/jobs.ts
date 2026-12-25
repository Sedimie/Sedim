// src/sedim/auth/jobs.ts
// The background job that sends the emails of auth.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { resolveConfig } from './adapters/framework/framework-config.js'
import { authConfig } from './config.js'
import { type EmailOptions, sendEmail } from './core/email-transport.js'

// The emails hold login links, and whoever can read the database must not be able to use those
const key = () => createHmac('sha256', authConfig.secret).update('sedim-queued-email-v1').digest()

export function sealEmail(mail: EmailOptions): { sealed: string } {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(), nonce)
  const text = Buffer.concat([cipher.update(JSON.stringify(mail), 'utf8'), cipher.final()])
  return { sealed: Buffer.concat([nonce, cipher.getAuthTag(), text]).toString('base64url') }
}

export async function sendQueuedEmail({ sealed }: { sealed: string }): Promise<void> {
  const bytes = Buffer.from(sealed, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', key(), bytes.subarray(0, 12), { authTagLength: 16 })
  decipher.setAuthTag(bytes.subarray(12, 28))
  const mail = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')) as EmailOptions
  const { queue: _, ...email } = resolveConfig(authConfig).email
  await sendEmail(mail, email)
}
