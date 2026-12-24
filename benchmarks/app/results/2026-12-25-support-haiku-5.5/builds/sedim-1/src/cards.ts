/** A run of digits, optionally split by single spaces or dashes. */
const DIGIT_RUN = /\d+(?:[ -]+\d+)*/g

/**
 * Replaces payment card numbers (13 to 19 digits, optionally grouped with spaces or dashes)
 * with `[card removed]`. Other digit runs are left as they are.
 */
export function redactCards(text: string): string {
  return text.replace(DIGIT_RUN, (run) => {
    const digits = run.replace(/\D/g, '').length
    return digits >= 13 && digits <= 19 ? '[card removed]' : run
  })
}
