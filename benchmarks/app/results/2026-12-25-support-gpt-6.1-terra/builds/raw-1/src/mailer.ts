import { appendFileSync } from 'node:fs'

/** Development mailer. Every email the app sends must go through here. */
export function sendMail(mail: { to: string; subject: string; text: string }): void {
  appendFileSync(process.env['MAIL_FILE'] ?? 'mail.jsonl', `${JSON.stringify(mail)}\n`)
}
