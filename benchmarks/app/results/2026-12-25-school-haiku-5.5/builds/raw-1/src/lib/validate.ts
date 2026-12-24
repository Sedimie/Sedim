import { badRequest, charLength } from './http.js'

/** A name is 1 to 60 characters and not blank. Returns the trimmed name. */
export function parseName(value: unknown, field = 'name'): string {
  if (typeof value !== 'string') throw badRequest(`${field} must be a string`)
  const name = value.trim()
  if (name.length === 0 || charLength(name) > 60) {
    throw badRequest(`${field} must be 1 to 60 characters and not blank`)
  }
  return name
}

export function parseEmail(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('email must be a string')
  const email = value.trim().toLowerCase()
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw badRequest('email is not valid')
  }
  return email
}

export function parseString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw badRequest(`${field} must be a string`)
  return value
}

export function parsePassword(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('password must be a string')
  if (charLength(value) < 8 || charLength(value) > 256) {
    throw badRequest('password must be 8 to 256 characters')
  }
  return value
}

/** Message bodies and edits: 1 to 500 characters. */
export function parseBody(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('body must be a string')
  const n = charLength(value)
  if (n < 1 || n > 500) throw badRequest('body must be 1 to 500 characters')
  return value
}

/** Homework text: 1 to 1000 characters. */
export function parseHomeworkText(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('text must be a string')
  const n = charLength(value)
  if (n < 1 || n > 1000) throw badRequest('text must be 1 to 1000 characters')
  return value
}

/** An existing calendar date as YYYY-MM-DD. */
export function parseDate(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw badRequest('due must be a date as YYYY-MM-DD')
  }
  const [y, m, d] = value.split('-').map(Number) as [number, number, number]
  const date = new Date(Date.UTC(y, m - 1, d))
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw badRequest('due must be an existing date')
  }
  return value
}

/** Client chosen id: up to 64 letters and digits. */
export function parseClientId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(value)) {
    throw badRequest('clientId must be 1 to 64 letters and digits')
  }
  return value
}

/** A positive integer id from a route parameter, or null when it is not one. */
export function parseId(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/** A non-negative integer from a JSON body or query string. */
export function parseSeq(value: unknown, field = 'seq'): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
    throw badRequest(`${field} must be a whole number of 0 or more`)
  }
  return n
}
