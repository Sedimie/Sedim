// Digits, possibly separated by spaces or dashes of any kind.
const RUN = /\d+(?:[\p{Zs}\t\p{Pd}]+\d+)*/gu

/**
 * Replaces payment card numbers (13 to 19 digits) with "[card removed]".
 * Every stretch of whole digit groups with 13 to 19 digits counts, so a card followed by
 * other numbers ("4111 1111 1111 1111 12 25") cannot slip through. A single unbroken
 * number longer than 19 digits is not a card and stays.
 */
export function removeCards(text: string): string {
  return text.replace(RUN, (run) => {
    const groups = [...run.matchAll(/\d+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length }))
    const found: { start: number; end: number }[] = []
    groups.forEach((first, i) => {
      let digits = 0
      for (let j = i; j < groups.length; j++) {
        const group = groups[j]!
        digits += group.end - group.start
        if (digits > 19) break
        if (digits < 13) continue
        const last = found.at(-1)
        if (last && first.start < last.end) last.end = Math.max(last.end, group.end)
        else found.push({ start: first.start, end: group.end })
      }
    })
    return found.reduceRight((out, { start, end }) => out.slice(0, start) + '[card removed]' + out.slice(end), run)
  })
}
