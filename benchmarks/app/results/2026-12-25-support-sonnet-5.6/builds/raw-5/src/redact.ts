const SEPARATOR = String.raw`[\s\u200b\-\u2010-\u2015\u2212]`
const DIGIT_RUN = new RegExp(String.raw`\d+(?:${SEPARATOR}+\d+)*`, 'g')
const REMOVED = '[card removed]'

function passesLuhn(digits: string): boolean {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i])
    if (i % 2 === 1) n = n * 2 > 9 ? n * 2 - 9 : n * 2
    sum += n
  }
  return sum % 10 === 0
}

function redactRun(run: string): string {
  const groups = [...run.matchAll(/\d+/g)].map((m) => ({ digits: m[0], start: m.index, end: m.index + m[0].length }))
  const total = groups.reduce((n, g) => n + g.digits.length, 0)
  if (total < 13) return run
  if (total <= 19) return REMOVED

  // More digits than one card: a card next to an expiry date, a second card, and so on.
  // Remove every stretch of whole groups that is a valid card number.
  const marked = groups.map(() => false)
  for (let from = 0; from < groups.length; from++) {
    let digits = ''
    for (let to = from; to < groups.length; to++) {
      digits += groups[to]!.digits
      if (digits.length > 19) break
      if (digits.length >= 13 && passesLuhn(digits)) marked.fill(true, from, to + 1)
    }
  }

  let out = ''
  let copied = 0
  for (let i = 0; i < groups.length; i++) {
    if (!marked[i]) continue
    let last = i
    while (marked[last + 1]) last++
    out += run.slice(copied, groups[i]!.start) + REMOVED
    copied = groups[last]!.end
    i = last
  }
  return out + run.slice(copied)
}

/** Replaces payment card numbers: 13 to 19 digits, possibly split by spaces or dashes. */
export const redactCards = (text: string) => text.replace(DIGIT_RUN, redactRun)
