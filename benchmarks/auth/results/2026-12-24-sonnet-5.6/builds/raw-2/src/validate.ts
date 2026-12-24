import { config } from './config'

// ASCII only: stops look-alike characters from slipping past the domain block or admin check.
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i

export function parseEmail(input: string | null): string | null {
  if (input === null) return null
  const email = input.trim()
  return email.length <= 254 && EMAIL.test(email) ? email.toLowerCase() : null
}

/** A blocked domain also blocks its subdomains. */
export function isBlocked(email: string): boolean {
  const domain = email.slice(email.lastIndexOf('@') + 1)
  return config.blockedDomains.some((d) => domain === d || domain.endsWith(`.${d}`))
}

export const validPassword = (p: string | null): p is string => p !== null && p.length >= 8 && p.length <= 1024
