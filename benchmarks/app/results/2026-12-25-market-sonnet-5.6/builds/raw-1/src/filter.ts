import { fail, length } from './lib'

const MAX_MESSAGE = 2000

// Deliberately generous: umlauts, +tags, quoted names and IP addresses count too.
const EMAIL =
  /(?:"[^"\n]*"|[\p{L}\p{M}\p{N}.!#$%&'*+/=?^_`{|}~-]+)@(?:\[[0-9a-f.:]+\]|[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)+)/giu

/** Checks a chat text and returns what may be stored. */
export function cleanText(value: unknown, name: string, max = MAX_MESSAGE): string {
  if (typeof value !== 'string' || !value.trim()) return fail(400, `${name} is required`)
  // Length first: it also bounds the work the patterns below can do.
  if (length(value) > max) fail(400, `${name} can have at most ${max} characters`)
  if (/https?:\/\//i.test(value)) fail(400, 'Links are not allowed')
  return value.replace(EMAIL, '[email hidden]')
}
