// Groups of digits with spaces or dashes between them.
const RUN = /\d+(?:[\p{Zs}\t\p{Pd}]+\d+)*/gu

/**
 * Replaces 13 to 19 digits with `[card removed]`. A card number can stand next to other numbers
 * ("4111 1111 1111 1111 2027 123"), so every stretch of whole groups with 13 to 19 digits counts.
 * One unbroken number of 20 digits or more is not a card.
 */
export function removeCards(text: string): string {
  return text.replace(RUN, run => {
    const groups = [...run.matchAll(/\d+/g)]
    const covered = groups.map(() => false)
    for (let from = 0; from < groups.length; from++) {
      let digits = 0
      for (let to = from; to < groups.length; to++) {
        digits += groups[to]![0].length
        if (digits > 19) break
        if (digits >= 13) covered.fill(true, from, to + 1)
      }
    }

    let result = ''
    let copied = 0
    for (let i = 0; i < groups.length; i++) {
      if (!covered[i]) continue
      const start = groups[i]!.index
      while (covered[i + 1]) i++
      result += `${run.slice(copied, start)}[card removed]`
      copied = groups[i]!.index + groups[i]![0].length
    }
    return result + run.slice(copied)
  })
}
