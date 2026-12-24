import { HttpError } from '../http'

const MAX_MESSAGE_CHARS = 1000
const MAX_TITLE_CHARS = 100

/**
 * A card number is 13 to 19 digits, optionally with a single space or dash
 * between digits. It must not touch other digits, so a longer number is left alone.
 */
const CARD_RE = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g

export function redactCards(text: string): string {
  return text.replace(CARD_RE, '[card removed]')
}

const charCount = (s: string) => [...s].length

/** Validates a message body and returns the text to store (card numbers removed). */
export function cleanMessageBody(v: unknown): string {
  if (typeof v !== 'string') throw new HttpError(400, 'body must be text')
  if (charCount(v) < 1 || charCount(v) > MAX_MESSAGE_CHARS) {
    throw new HttpError(400, `message must be 1 to ${MAX_MESSAGE_CHARS} characters`)
  }
  const redacted = redactCards(v)
  if (charCount(redacted) > MAX_MESSAGE_CHARS) {
    throw new HttpError(400, `message must be 1 to ${MAX_MESSAGE_CHARS} characters`)
  }
  return redacted
}

/** Group title: null when absent or blank. */
export function parseTitle(v: unknown): string | null {
  if (v === undefined || v === null) return null
  if (typeof v !== 'string') throw new HttpError(400, 'title must be text')
  const title = v.trim()
  if (title === '') return null
  if (charCount(title) > MAX_TITLE_CHARS) throw new HttpError(400, `title must be at most ${MAX_TITLE_CHARS} characters`)
  return title
}

/** Parses an id given as a number or a numeric string. Null when it is not a positive integer. */
export function parseId(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : NaN
  return Number.isSafeInteger(n) && n > 0 ? n : null
}
