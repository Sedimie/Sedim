import { config } from './config'

/** Rule 4: team members are people whose email is at TEAM_DOMAIN. */
export function isTeamEmail(email: string): boolean {
  if (!config.teamDomain) return false
  const at = email.lastIndexOf('@')
  return at >= 0 && email.slice(at + 1).toLowerCase() === config.teamDomain
}

/** Rule 5: 13 to 19 digits, optionally with one space or dash between digits. */
const CARD_PATTERN = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g

export function redactCards(text: string): string {
  return text.replace(CARD_PATTERN, '[card removed]')
}

export function isValidEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

export function charCount(text: string): number {
  return [...text].length
}

export const MESSAGE_MAX = 1000
export const NAME_MAX = 60
export const PASSWORD_MIN = 8
export const PASSWORD_MAX = 200
export const TITLE_MAX = 100

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

export function badRequest(message: string): never {
  throw new HttpError(400, message)
}
