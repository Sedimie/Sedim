/** The text without outer spaces, or null if it is not a string of `min` to `max` characters. */
export function textBetween(value: unknown, min: number, max: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  const length = [...text].length // an emoji is one character, not two
  return length >= min && length <= max ? text : null
}

// Letters of every alphabet, because addresses like jürgen@müller.de are real
const EMAIL = /(?:"[^"\n]{1,64}"|[\p{L}\p{M}\p{N}.!#$%&'*+/=?^_`{|}~-]+)@(?:\[[^\]\s]{1,64}\]|(?:[\p{L}\p{M}\p{N}-]+\.)+[\p{L}\p{M}\p{N}-]{2,})/gu

export const hideEmails = (text: string) => text.replace(EMAIL, '[email hidden]')
export const hasLink = (text: string) => /https?:\/\//i.test(text)
