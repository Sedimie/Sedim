import { domainToASCII } from 'node:url'

/** Lowercase ASCII form of a domain, or null if it is not a plausible domain. */
export function normalizeDomain(input: string): string | null {
  // domainToASCII parses like a URL host (it would decode "%2e"), so restrict first.
  if (/[\x00-\x2c\x2f\x3a-\x40\x5b-\x60\x7b-\x7f]/.test(input)) return null
  const domain = domainToASCII(input).replace(/\.$/, '')
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
  if (domain.length > 253) return null
  return new RegExp(`^(?:${label}\\.)+${label}$`).test(domain) ? domain : null
}

export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 320) return null
  const parts = input.trim().split('@')
  if (parts.length !== 2) return null
  const [local, rawDomain] = parts as [string, string]
  // ASCII-only local part: no header injection and no look-alike characters.
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/.test(local)) return null
  const domain = normalizeDomain(rawDomain)
  if (!domain) return null
  return `${local.toLowerCase()}@${domain}`
}

/** A blocked domain also blocks its subdomains. */
export function isBlocked(email: string, blocked: readonly string[]): boolean {
  const domain = email.slice(email.indexOf('@') + 1)
  return blocked.some((b) => domain === b || domain.endsWith(`.${b}`))
}
