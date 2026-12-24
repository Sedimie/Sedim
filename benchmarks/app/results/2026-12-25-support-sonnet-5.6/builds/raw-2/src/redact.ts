// Spaces, tabs and every kind of dash, including the ones phones like to insert.
const SEPARATOR = '[\\p{Zs}\\t\\p{Pd}\\u2212]'
const RUN = new RegExp(`\\d(?:${SEPARATOR}*\\d)*`, 'gu')

/**
 * Replaces card numbers: 13 to 19 digits, possibly split into groups.
 * In a longer chain of groups (a card followed by its expiry date, two cards
 * in a row) every stretch of groups that could be a card is removed.
 */
export function redactCards(text: string): string {
  return text.replace(RUN, (run) => {
    const groups = [...run.matchAll(/\d+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length }))
    const spans: { start: number; end: number }[] = []
    for (let i = 0; i < groups.length; i++) {
      let digits = 0
      for (let j = i; j < groups.length; j++) {
        digits += groups[j]!.end - groups[j]!.start
        if (digits > 19) break
        if (digits < 13) continue
        const last = spans[spans.length - 1]
        if (last && groups[i]!.start < last.end) last.end = Math.max(last.end, groups[j]!.end)
        else spans.push({ start: groups[i]!.start, end: groups[j]!.end })
      }
    }
    let result = ''
    let from = 0
    for (const span of spans) {
      result += `${run.slice(from, span.start)}[card removed]`
      from = span.end
    }
    return result + run.slice(from)
  })
}
