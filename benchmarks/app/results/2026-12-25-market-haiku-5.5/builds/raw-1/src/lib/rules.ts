import { bad } from './http'

export const COUNTRIES = ['DE', 'AT', 'CH'] as const
export type Country = (typeof COUNTRIES)[number]

export const MAX_MESSAGE_CHARS = 2000
export const MAX_GROUP_MEMBERS = 50

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const EMAIL_IN_TEXT_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
const LINK_RE = /https?:\/\//i
const CLIENT_ID_RE = /^[A-Za-z0-9]{1,64}$/

/** Counts characters as the user sees them (code points, not UTF-16 units). */
export function charCount(text: string): number {
  return [...text].length
}

export function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') bad('email is required')
  const email = value.trim().toLowerCase()
  if (email.length > 254 || !EMAIL_RE.test(email)) bad('email is not valid')
  return email
}

export function password(value: unknown): string {
  if (typeof value !== 'string') bad('password is required')
  if (value.length < 8 || value.length > 200) bad('password must be 8 to 200 characters')
  return value
}

/** 2 to 30 characters after trimming, and not only spaces. Returns the trimmed name. */
export function displayName(value: unknown): string {
  if (typeof value !== 'string') bad('displayName is required')
  const name = value.trim()
  const n = charCount(name)
  if (n < 2 || n > 30) bad('displayName must be 2 to 30 characters')
  return name
}

export function country(value: unknown): Country {
  if (typeof value !== 'string' || !(COUNTRIES as readonly string[]).includes(value)) {
    bad('country must be DE, AT or CH')
  }
  return value as Country
}

/** 3 to 80 characters after trimming. */
export function listingTitle(value: unknown): string {
  if (typeof value !== 'string') bad('title is required')
  const title = value.trim()
  const n = charCount(title)
  if (n < 3 || n > 80) bad('title must be 3 to 80 characters')
  return title
}

/** A whole number above 0. */
export function priceCents(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    bad('priceCents must be a whole number above 0')
  }
  return value
}

/** Group chat title: 1 to 80 characters after trimming. */
export function chatTitle(value: string): string {
  const title = value.trim()
  if (charCount(title) > 80) bad('title must be at most 80 characters')
  return title
}

export function clientId(value: unknown): string {
  if (typeof value !== 'string' || !CLIENT_ID_RE.test(value)) {
    bad('clientId must be 1 to 64 letters and digits')
  }
  return value
}

/**
 * Validates and cleans a chat message body (new or edited).
 * Links are refused. Email addresses are replaced with "[email hidden]".
 * The length limit is checked on the submitted text and on the stored text.
 */
export function chatBody(value: unknown): string {
  if (typeof value !== 'string') bad('body is required')
  const text = value.trim()
  if (text.length === 0) bad('message is empty')
  if (LINK_RE.test(text)) bad('links are not allowed in messages')
  if (charCount(text) > MAX_MESSAGE_CHARS) bad(`message is longer than ${MAX_MESSAGE_CHARS} characters`)
  const stored = text.replace(EMAIL_IN_TEXT_RE, '[email hidden]')
  if (charCount(stored) > MAX_MESSAGE_CHARS) bad(`message is longer than ${MAX_MESSAGE_CHARS} characters`)
  return stored
}
