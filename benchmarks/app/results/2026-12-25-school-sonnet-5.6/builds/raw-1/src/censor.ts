import { config } from './config'

// A word is delimited by anything that is not a letter, combining mark or digit (in any language).
const WORD_CHAR = '[\\p{L}\\p{M}\\p{N}]'
const words = config.blockedWords
  .map(w => w.normalize('NFC'))
  .sort((a, b) => b.length - a.length)
  .map(w => w.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'))
const pattern = words.length ? new RegExp(`(?<!${WORD_CHAR})(?:${words.join('|')})(?!${WORD_CHAR})`, 'giu') : null

export function censor(message: string): string {
  const normalized = message.normalize('NFC')
  return pattern ? normalized.replace(pattern, '***') : normalized
}
