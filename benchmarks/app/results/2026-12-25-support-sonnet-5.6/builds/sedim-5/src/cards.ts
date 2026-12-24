// Payment card numbers: 13 to 19 digits, also with spaces or dashes between them.
const SEPARATOR = String.raw`[\p{Zs}\t\p{Pd}]`
const DIGIT_RUN = new RegExp(String.raw`\d(?:${SEPARATOR}*\d)*`, 'gu')
const GROUPS = new RegExp(`(${SEPARATOR}+)`, 'u')
const REMOVED = '[card removed]'

const isCardLength = (digits: number) => digits >= 13 && digits <= 19

/**
 * A run longer than a card can be a card next to other numbers, or two cards. Takes out every stretch of
 * whole groups that has the length of a card. One unbroken number of 20 or more digits stays.
 */
function cleanRun(run: string): string {
  const parts = run.split(GROUPS) // group, separator, group, ...
  let out = ''
  let start = 0
  while (start < parts.length) {
    let digits = 0
    let end = -1
    for (let i = start; i < parts.length; i += 2) {
      digits += parts[i]!.length
      if (digits > 19) break
      if (isCardLength(digits)) end = i
    }
    const last = end === -1 ? start : end
    out += (end === -1 ? parts[start]! : REMOVED) + (parts[last + 1] ?? '')
    start = last + 2
  }
  return out
}

export const removeCards = (text: string) => text.replace(DIGIT_RUN, cleanRun)
