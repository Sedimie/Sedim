/**
 * Replaces blocked words with `***`. Only whole words count (a word is not
 * matched inside a longer word), and case does not matter.
 */
export function makeWordFilter(words: string[]): (text: string) => string {
  const unique = [...new Set(words.map((w) => w.toLowerCase()))].filter((w) => w.length > 0)
  if (unique.length === 0) return (text) => text

  const alternatives = unique
    .sort((a, b) => b.length - a.length)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternatives})(?![\\p{L}\\p{N}_])`, 'giu')
  return (text) => text.replace(pattern, '***')
}
