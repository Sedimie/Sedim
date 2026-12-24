// A digit run: digits with any number of spaces or dashes between them.
const RUN = /\d(?:[\t\p{Zs}\p{Pd}]*\d)*/gu
const REMOVED = '[card removed]'

function redactRun(run: string): string {
  const groups = [...run.matchAll(/\d+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length }))
  // Every stretch of whole groups that adds up to 13-19 digits is a card number. A run can
  // hold more than one, or other numbers next to a card, so overlapping stretches are joined.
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
    const start = groups[i]!.start
    const last = spans.at(-1)
    if (last && start < last.end) last.end = Math.max(last.end, end)
    else spans.push({ start, end })
  }
  let out = ''
  let from = 0
  for (const span of spans) {
    out += run.slice(from, span.start) + REMOVED
    from = span.end
  }
  return out + run.slice(from)
}

export const redactCards = (text: string) => text.replace(RUN, redactRun)
