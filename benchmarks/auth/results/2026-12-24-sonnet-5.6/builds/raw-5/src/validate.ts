import { config } from './config'

// ASCII only: rules out look-alike characters. International domains use punycode.
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/i

export function normalizeEmail(input: string): string | null {
  const email = input.trim()
  return email.length <= 254 && EMAIL.test(email) ? email.toLowerCase() : null
}

export function isBlockedDomain(email: string): boolean {
  const domain = email.slice(email.lastIndexOf('@') + 1)
  return config.blockedDomains.some((d) => domain === d || domain.endsWith(`.${d}`))
}

export const validPassword = (password: string) => password.length >= 8 && password.length <= 200
