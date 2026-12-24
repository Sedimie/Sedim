// Digits, possibly separated by spaces or dashes (including the look-alikes phones type).
const RUN = /\d(?:[\p{Zs}\t\p{Pd}]*\d)*/gu

/**
 * Replaces card numbers: every stretch of whole digit groups with 13 to 19 digits.
 * Looking at groups, not only at the whole run, also catches a card that has
 * other numbers next to it, as in "2 4111 1111 1111 1111 1234".
 */
export function removeCards(text: string): string {
  return text.replace(RUN, (run) => {
    const groups = [...run.matchAll(/\d+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length }))
    const found: { start: number; end: number }[] = []
    for (let first = 0; first < groups.length; first++) {
      let digits = 0
      let end = 0
      for (let i = first; i < groups.length; i++) {
        digits += groups[i]!.end - groups[i]!.start
        if (digits > 19) break
        if (digits >= 13) end = groups[i]!.end
      }
      if (!end) continue
      const start = groups[first]!.start
      const previous = found[found.length - 1]
      if (previous && start < previous.end) previous.end = Math.max(previous.end, end)
      else found.push({ start, end })
    }
    let out = ''
    let copied = 0
    for (const { start, end } of found) {
      out += run.slice(copied, start) + '[card removed]'
      copied = end
    }
    return out + run.slice(copied)
  })
}
