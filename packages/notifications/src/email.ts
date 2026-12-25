// src/sedim/notifications/email.ts
// How the emails look. Change it to fit your product.

export interface Email {
  to: string
  subject: string
  html: string
  text: string
}

interface Content {
  to: string
  title: string
  body: string
  /** The full address of what it is about. */
  url: string | null
  /** The kind, as people know it from their settings. */
  label: string
  /** The page that stops emails of this kind. Null if nobody can turn them off. */
  stopUrl: string | null
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

export function writeEmail({ to, title, body, url, label, stopUrl }: Content): Email {
  const why = `You get this email because of your notification settings for "${label}".`
  return {
    to,
    // a line break could add headers of its own
    subject: title.replace(/\s+/g, ' '),
    html: `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: sans-serif; max-width: 480px; margin: 2rem auto; color: #111; line-height: 1.5;">
  <h2 style="font-size: 1.125rem;">${escapeHtml(title)}</h2>
  <p style="white-space: pre-line;">${escapeHtml(body)}</p>
  ${url ? `<p><a href="${escapeHtml(url)}">Open it</a></p>` : ''}
  ${stopUrl ? `<p style="color: #666; font-size: 0.8125rem;">${escapeHtml(why)} <a href="${escapeHtml(stopUrl)}" style="color: #666;">Stop these emails</a></p>` : ''}
</body>
</html>`,
    text: [title, body, url, stopUrl && `${why} Stop these emails: ${stopUrl}`].filter(Boolean).join('\n\n'),
  }
}
