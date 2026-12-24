// Digit groups joined by spaces or dashes (including the look-alikes that phones and editors insert).
const RUN = /\d+(?:[\p{Zs}\t\p{Pd}]+\d+)*/gu

/**
 * Replaces payment card numbers (13 to 19 digits) with `[card removed]`.
 * A longer run, such as a card followed by another number, is searched group by group.
 */
export function removeCards(text: string): string {
  return text.replace(RUN, (run) => {
    const groups = [...run.matchAll(/\d+/g)]
    let result = ''
    let copied = 0
    for (let first = 0; first < groups.length; first++) {
      let digits = 0
      let last = -1
      for (let i = first; i < groups.length; i++) {
        digits += groups[i]![0].length
        if (digits > 19) break
        if (digits >= 13) last = i
      }
      if (last < 0) continue
      result += run.slice(copied, groups[first]!.index) + '[card removed]'
      copied = groups[last]!.index + groups[last]![0].length
      first = last
    }
    return result + run.slice(copied)
  })
}
