// Digits with any number of spaces or dashes (also the typographic ones) between them.
const RUN = /\d(?:[\p{Zs}\t\p{Pd}]*\d)*/gu
const REMOVED = '[card removed]'

/** Replaces payment card numbers (13 to 19 digits). */
export function removeCards(body: string): string {
  return body.replace(RUN, run => {
    const groups = [...run.matchAll(/\d+/g)].map(m => ({ start: m.index, end: m.index + m[0].length, size: m[0].length }))
    const total = groups.reduce((sum, g) => sum + g.size, 0)
    if (total < 13) return run
    if (total <= 19) return REMOVED

    // A longer run can be a card next to other numbers ("4111 1111 1111 1111 2027"):
    // remove every stretch of whole groups that has 13 to 19 digits.
    const cards: { start: number; end: number }[] = []
    for (let i = 0; i < groups.length; i++) {
      let digits = 0
      for (let j = i; j < groups.length && (digits += groups[j]!.size) <= 19; j++) {
        if (digits < 13) continue
        const last = cards.at(-1)
        if (last && groups[i]!.start <= last.end) last.end = Math.max(last.end, groups[j]!.end)
        else cards.push({ start: groups[i]!.start, end: groups[j]!.end })
      }
    }
    return cards.reduceRight((text, c) => text.slice(0, c.start) + REMOVED + text.slice(c.end), run)
  })
}
