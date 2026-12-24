import { domainToASCII } from 'node:url'

const LOCAL_PART = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/

/** Lower-case ASCII (punycode) form of a domain, or null if it is not a plain domain name. */
export function normalizeDomain(raw: string): string | null {
  // domainToASCII would truncate or decode these instead of refusing them
  if (/[\s/\\?#:%@[\]]/.test(raw)) return null
  const domain = domainToASCII(raw)
  return DOMAIN.test(domain) ? domain : null
}

/**
 * The one spelling under which an address is stored, checked and mailed.
 * Returns null for anything that is not a single plain address.
 */
export function normalizeEmail(raw: string): string | null {
  const email = raw.trim()
  const at = email.lastIndexOf('@')
  if (at < 1 || email.length > 254) return null
  const local = email.slice(0, at).toLowerCase()
  const domain = normalizeDomain(email.slice(at + 1))
  return domain && LOCAL_PART.test(local) ? `${local}@${domain}` : null
}
