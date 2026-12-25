// src/core/email-transport.ts
// ── Email transport abstraction ─────────────────────────────────────────
// Supports multiple transport backends. Set via AuthConfig.email.transport.
//
//   nodemailer  — generic SMTP (default, works everywhere)
//   resend      — Resend API (https://resend.com)
//   postmark    — Postmark API (https://postmarkapp.com)
//   ses         — AWS SES HTTP API (via fetch, no SDK needed)
//   custom      — your own function
//
// Usage in AuthConfig:
//
//   email: { transport: 'nodemailer', smtp: { host, port, user, pass, from } }
//   email: { transport: 'resend', resend: { apiKey: process.env.RESEND_API_KEY! } }
//   email: { transport: 'postmark', postmark: { apiKey: process.env.POSTMARK_API_KEY! } }
//   email: { transport: 'ses', ses: { region, accessKeyId, secretAccessKey } }
//   email: { transport: 'custom', send: ({ to, subject, html, text }) => myMailer(...) }

import { createHash, createHmac } from 'node:crypto'

export interface EmailOptions {
  to: string
  subject: string
  html: string
  text?: string
  from?: string
}

// ── Transport interfaces ───────────────────────────────────────────────

export interface SmtpConfig {
  host: string
  port?: number   // defaults to 587
  user: string
  pass: string
  from?: string   // defaults to 'Sedim <noreply@sedim.dev>'
  secure?: boolean // defaults to false (true = port 465)
}

export interface ResendConfig {
  apiKey: string
}

export interface PostmarkConfig {
  apiKey: string
}

export interface SesConfig {
  region: string
  accessKeyId?: string      // uses env AWS credentials if omitted
  secretAccessKey?: string
  from: string               // SES requires a verified sender
}

// ── Resend transport ─────────────────────────────────────────────────

async function sendViaResend(cfg: ResendConfig, opts: EmailOptions): Promise<void> {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: opts.from ?? 'Sedim <noreply@sedim.dev>',
      to: opts.to,
      subject: opts.subject,
      html: opts.html,
      text: opts.text,
    }),
  })
  if (!res.ok) throw new Error(`Resend error: ${res.status} ${await res.text()}`)
}

// ── Postmark transport ──────────────────────────────────────────────

async function sendViaPostmark(cfg: PostmarkConfig, opts: EmailOptions): Promise<void> {
  const res = await fetch('https://api.postmarkapp.com/email', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify({
      From: opts.from ?? 'Sedim <noreply@sedim.dev>',
      To: opts.to,
      Subject: opts.subject,
      HtmlBody: opts.html,
      TextBody: opts.text,
    }),
  })
  if (!res.ok) throw new Error(`Postmark error: ${res.status} ${await res.text()}`)
}

// ── AWS SES transport ─────────────────────────────────────────────────

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const hmac = (key: string | Buffer, text: string) => createHmac('sha256', key).update(text).digest()

/** AWS Signature Version 4: the Authorization header for a request. `headers` needs host and x-amz-date. */
export function signAws(
  request: { method: string; path: string; query?: string; headers: Record<string, string>; body: string },
  { service, region, accessKeyId, secretAccessKey }: { service: string; region: string; accessKeyId: string; secretAccessKey: string },
): string {
  const time = request.headers['x-amz-date'] ?? ''
  const names = Object.keys(request.headers).sort()
  const canonical = [
    request.method,
    request.path,
    request.query ?? '',
    ...names.map(name => `${name}:${request.headers[name]?.trim()}`),
    '',
    names.join(';'),
    sha256(request.body),
  ].join('\n')
  const scope = `${time.slice(0, 8)}/${region}/${service}/aws4_request`
  const key = [region, service, 'aws4_request'].reduce(hmac, hmac(`AWS4${secretAccessKey}`, time.slice(0, 8)))
  const signature = hmac(key, `AWS4-HMAC-SHA256\n${time}\n${scope}\n${sha256(canonical)}`).toString('hex')
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`
}

async function sendViaSes(cfg: SesConfig, opts: EmailOptions): Promise<void> {
  const accessKeyId = cfg.accessKeyId ?? process.env['AWS_ACCESS_KEY_ID']
  const secretAccessKey = cfg.secretAccessKey ?? process.env['AWS_SECRET_ACCESS_KEY']
  if (!accessKeyId || !secretAccessKey) throw new Error('SES needs AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY')
  const token = process.env['AWS_SESSION_TOKEN']

  const host = `email.${cfg.region}.amazonaws.com`
  const path = '/v2/email/outbound-emails'
  const part = (data: string) => ({ Data: data, Charset: 'UTF-8' })
  const body = JSON.stringify({
    FromEmailAddress: cfg.from,
    Destination: { ToAddresses: [opts.to] },
    Content: {
      Simple: {
        Subject: part(opts.subject),
        Body: { Html: part(opts.html), ...(opts.text && { Text: part(opts.text) }) },
      },
    },
  })
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    host,
    'x-amz-date': new Date().toISOString().replace(/[-:]|\.\d+/g, ''),
    // temporary credentials, such as those of a role
    ...(!cfg.accessKeyId && token && { 'x-amz-security-token': token }),
  }
  const authorization = signAws({ method: 'POST', path, headers, body }, { service: 'ses', region: cfg.region, accessKeyId, secretAccessKey })
  const res = await fetch(`https://${host}${path}`, { method: 'POST', headers: { ...headers, authorization }, body })
  if (!res.ok) throw new Error(`SES error: ${res.status} ${await res.text()}`)
}

// ── Nodemailer transport ────────────────────────────────────────────

async function sendViaSmtp(cfg: SmtpConfig, opts: EmailOptions): Promise<void> {
  // Lazy import to avoid hard dependency when not using SMTP
  const nodemailer = await import('nodemailer')
  const transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port ?? 587,
    secure: cfg.secure ?? false,
    auth: { user: cfg.user, pass: cfg.pass },
  })
  await transporter.sendMail({ from: cfg.from ?? 'Sedim <noreply@sedim.dev>', ...opts })
}

// ── Unified sendEmail ────────────────────────────────────────────────

export type EmailTransportType = 'nodemailer' | 'resend' | 'postmark' | 'ses' | 'custom'

export interface EmailTransportConfig {
  transport: EmailTransportType
  smtp?: SmtpConfig
  resend?: ResendConfig
  postmark?: PostmarkConfig
  ses?: SesConfig
  send?: (email: EmailOptions) => Promise<void> | void
  /** Defaults to 'Sedim <noreply@sedim.dev>' */
  defaultFrom?: string
  /** Takes the email to send it later, such as from a background job. */
  queue?: (email: EmailOptions) => Promise<unknown>
}

/** Vercel freezes a function once it has answered. This asks it to wait for work that is still going on. */
function keepAlive(work: Promise<unknown>): void {
  type Vercel = { get?(): { waitUntil?(work: Promise<unknown>): void } | undefined }
  const vercel = (globalThis as Record<symbol, unknown>)[Symbol.for('@vercel/request-context')] as Vercel | undefined
  vercel?.get?.()?.waitUntil?.(work.catch(() => {}))
}

/** The answer to the visitor does not wait for this, so its time does not tell whether an address has an account. */
export function sendEmail(opts: EmailOptions, config: EmailTransportConfig): Promise<unknown> {
  // in tests the app sends its own emails, because another app on the same database could take the job
  const sent = config.queue && !process.env['SEDIM_TEST_OUTBOX'] ? config.queue(opts) : deliver(opts, config)
  keepAlive(sent)
  return sent
}

async function deliver(opts: EmailOptions, config: EmailTransportConfig): Promise<void> {
  const from = opts.from ?? config.defaultFrom ?? 'Sedim <noreply@sedim.dev>'
  const enriched = { ...opts, from }

  // set by startApp in sedim/testing.ts, which reads the emails there. Tests never use a real mail service
  const outbox = process.env['SEDIM_TEST_OUTBOX']
  // #if d1
  if (outbox?.startsWith('http')) return void (await fetch(outbox, { method: 'POST', body: JSON.stringify(enriched) }))
  // #endif
  // #if server
  if (outbox) {
    const { rename, writeFile } = await import('node:fs/promises')
    const file = `${outbox}/${Date.now()}-${crypto.randomUUID()}`
    await writeFile(file, JSON.stringify(enriched))
    await rename(file, `${file}.json`) // so nobody reads half an email
    return
  }
  // #endif

  switch (config.transport) {
    case 'resend':
      if (!config.resend) throw new Error('Resend transport requires { apiKey }')
      await sendViaResend(config.resend, enriched)
      break
    case 'postmark':
      if (!config.postmark) throw new Error('Postmark transport requires { apiKey }')
      await sendViaPostmark(config.postmark, enriched)
      break
    case 'ses':
      if (!config.ses) throw new Error('SES transport requires { region, from }')
      await sendViaSes(config.ses, enriched)
      break
    case 'custom':
      if (!config.send) throw new Error('Custom transport requires a send function')
      await config.send(enriched)
      break
    case 'nodemailer':
    default:
      if (!config.smtp) throw new Error('Nodemailer transport requires { host, port, user, pass }')
      await sendViaSmtp(config.smtp, enriched)
      break
  }
}

// ── Email templates ─────────────────────────────────────────────────

export function buildMagicLinkEmail(opts: { email: string; magicLinkUrl: string }): EmailOptions {
  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: sans-serif; max-width: 480px; margin: 2rem auto; color: #111;">
  <h2 style="color: #1a1a1a;">Sign in</h2>
  <p>Click the link below to sign in${opts.email ? ` as <strong>${opts.email}</strong>` : ''}. It expires in 15 minutes.</p>
  <a href="${opts.magicLinkUrl}" style="display: inline-block; margin: 1.5rem 0; padding: 0.75rem 1.5rem; background: #2563eb; color: #fff; text-decoration: none; border-radius: 6px; font-weight: 600;">Sign in</a>
  <p style="color: #666; font-size: 0.875rem;">If you didn't request this, you can safely ignore this email.</p>
</body>
</html>`
  const text = `Sign in\n\nClick this link to sign in${opts.email ? ` as ${opts.email}` : ''}: ${opts.magicLinkUrl}\n\nIt expires in 15 minutes. If you didn't request this, ignore this email.`
  return { to: opts.email, subject: 'Your sign-in link', html, text }
}

export function buildPasswordResetEmail(opts: { email: string; resetUrl: string }): EmailOptions {
  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: sans-serif; max-width: 480px; margin: 2rem auto; color: #111;">
  <h2 style="color: #1a1a1a;">Reset your password</h2>
  <p>Click the link below to reset your password${opts.email ? ` for <strong>${opts.email}</strong>` : ''}. It expires in 1 hour.</p>
  <a href="${opts.resetUrl}" style="display: inline-block; margin: 1.5rem 0; padding: 0.75rem 1.5rem; background: #dc2626; color: #fff; text-decoration: none; border-radius: 6px; font-weight: 600;">Reset password</a>
  <p style="color: #666; font-size: 0.875rem;">If you didn't request this, you can safely ignore this email.</p>
</body>
</html>`
  const text = `Reset your password\n\nClick this link to reset your password${opts.email ? ` for ${opts.email}` : ''}: ${opts.resetUrl}\n\nIt expires in 1 hour. If you didn't request this, ignore this email.`
  return { to: opts.email, subject: 'Reset your password', html, text }
}

export function buildVerifyEmail(opts: { email: string; verifyUrl: string }): EmailOptions {
  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: sans-serif; max-width: 480px; margin: 2rem auto; color: #111;">
  <h2 style="color: #1a1a1a;">Confirm your email</h2>
  <p>Click the link below in the browser where you are signed in. It expires in 1 hour.</p>
  <a href="${opts.verifyUrl}" style="display: inline-block; margin: 1.5rem 0; padding: 0.75rem 1.5rem; background: #2563eb; color: #fff; text-decoration: none; border-radius: 6px; font-weight: 600;">Confirm email</a>
  <p style="color: #666; font-size: 0.875rem;">If you didn't request this, you can safely ignore this email.</p>
</body>
</html>`
  const text = `Confirm your email\n\nOpen this link in the browser where you are signed in: ${opts.verifyUrl}\n\nIt expires in 1 hour. If you didn't request this, ignore this email.`
  return { to: opts.email, subject: 'Confirm your email', html, text }
}

export function buildEmailChangeEmail(opts: { email: string; url: string }): EmailOptions {
  return {
    to: opts.email,
    subject: 'Confirm your new email',
    html: `<p>Open this link in the browser where you are signed in. It expires in 1 hour.</p><p><a href="${opts.url}">Use this address for my account</a></p><p>If you didn't request this, ignore this email.</p>`,
    text: `Open this link in the browser where you are signed in, to use this address for your account: ${opts.url}\n\nIt expires in 1 hour. If you didn't request this, ignore this email.`,
  }
}

/** Tells people about a change to their account, in case it was not them. */
export function buildNoticeEmail(opts: { email: string; message: string }): EmailOptions {
  return { to: opts.email, subject: 'Your account', html: `<p>${opts.message}</p>`, text: opts.message }
}
// #if teams

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

export function buildTeamInviteEmail(opts: { email: string; team: string; from: string; url: string }): EmailOptions {
  const [team, from] = [escapeHtml(opts.team), escapeHtml(opts.from)]
  return {
    to: opts.email,
    subject: `Invitation to ${opts.team}`,
    html: `<p>${from} invited you to the team ${team}.</p><p><a href="${opts.url}">Join the team</a></p><p>The link works for 7 days, for an account with this email address.</p>`,
    text: `${opts.from} invited you to the team ${opts.team}. Join it here: ${opts.url}\n\nThe link works for 7 days, for an account with this email address.`,
  }
}
// #endif
