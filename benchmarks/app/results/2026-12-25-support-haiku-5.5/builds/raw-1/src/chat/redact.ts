// 13 to 19 digits, optionally separated by single spaces or dashes, not part of a longer digit run.
const CARD_NUMBER = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g

export function redactCards(text: string): string {
  return text.replace(CARD_NUMBER, '[card removed]')
}
