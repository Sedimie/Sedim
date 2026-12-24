// 13 to 19 digits, optionally with one space or dash between digits.
// The lookarounds stop it from matching inside a longer run of digits.
const CARD_NUMBER = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g

export function redactCards(text: string): string {
  return text.replace(CARD_NUMBER, '[card removed]')
}
