// Digits, possibly with spaces or dashes (of any kind) between them.
const RUN = /\d(?:[\p{Zs}\t\p{Pd}\u2212]*\d){12,}/gu

/**
 * Replaces card numbers: every stretch of whole digit groups that adds up to 13
 * to 19 digits. In a longer run (say two cards in a row) all such stretches are
 * removed, so that neighbouring numbers cannot hide a card.
 */
export function redactCards(text: string): string {
  return text.replace(RUN, (run) => {
    const groups = [...run.matchAll(/\d+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length }))
    const spans: { start: number; end: number }[] = []
    for (let i = 0; i < groups.length; i++) {
      let digits = 0
      let end = -1
      for (let j = i; j < groups.length; j++) {
        digits += groups[j]!.end - groups[j]!.start
        if (digits > 19) break
        if (digits >= 13) end = groups[j]!.end
      }
      if (end < 0) continue
      const last = spans.at(-1)
      if (last && groups[i]!.start < last.end) last.end = Math.max(last.end, end)
      else spans.push({ start: groups[i]!.start, end })
    }
    let out = ''
    let from = 0
    for (const span of spans) {
      out += `${run.slice(from, span.start)}[card removed]`
      from = span.end
    }
    return out + run.slice(from)
  })
}
