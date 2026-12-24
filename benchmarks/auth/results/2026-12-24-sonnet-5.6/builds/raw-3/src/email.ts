import { domainToASCII } from 'node:url'

const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/
const DOMAIN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/

/** Canonical ASCII form of a domain, or null if it is not a usable mail domain. */
export function normalizeDomain(input: string): string | null {
  const domain = domainToASCII(input.toLowerCase()).replace(/\.$/, '')
  return domain.length <= 253 && DOMAIN.test(domain) ? domain : null
}

/** Canonical form used for storage and comparison, or null if invalid. */
export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 320) return null
  const parts = input.trim().split('@')
  if (parts.length !== 2) return null
  const local = parts[0]!.toLowerCase()
  const domain = normalizeDomain(parts[1]!)
  if (!domain || local.length > 64 || !LOCAL.test(local)) return null
  return `${local}@${domain}`
}

/** True for a listed domain and any of its subdomains. */
export function isBlocked(email: string, blocked: string[]): boolean {
  const domain = email.slice(email.indexOf('@') + 1)
  return blocked.some((entry) => domain === entry || domain.endsWith(`.${entry}`))
}
