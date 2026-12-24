const words = (process.env['BLOCKED_WORDS'] ?? '')
  .split(',')
  .map((w) => w.trim().normalize('NFC'))
  .filter(Boolean)
  .sort((a, b) => b.length - a.length)
  .map((w) => w.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'))

// \b only knows ASCII letters, so "word" is spelled out to cover umlauts and other alphabets
const letter = '[\\p{L}\\p{M}\\p{N}_]'
const pattern = words.length ? new RegExp(`(?<!${letter})(?:${words.join('|')})(?!${letter})`, 'giu') : null

export const censor = (body: string) => (pattern ? body.normalize('NFC').replace(pattern, '***') : body)
