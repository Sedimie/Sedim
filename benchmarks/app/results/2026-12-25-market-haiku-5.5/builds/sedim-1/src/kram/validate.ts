// Input checks for Kram. Each returns the cleaned value, or an error code.

export const COUNTRIES = ['DE', 'AT', 'CH'] as const
export type Country = (typeof COUNTRIES)[number]

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string }

function isObject(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
}

/** Signup profile: displayName 2 to 30 characters (after trimming), country DE, AT or CH. */
export function checkProfile(input: unknown): Checked<{ displayName: string; country: Country }> {
  const body = isObject(input) ? input : {}
  const name = typeof body['displayName'] === 'string' ? body['displayName'].trim() : ''
  const length = [...name].length
  if (length < 2 || length > 30) return { ok: false, error: 'display-name-invalid' }
  const country = body['country']
  if (typeof country !== 'string' || !(COUNTRIES as readonly string[]).includes(country)) {
    return { ok: false, error: 'country-invalid' }
  }
  return { ok: true, value: { displayName: name, country: country as Country } }
}

/** Listing: title 3 to 80 characters (after trimming), price a whole number above 0. */
export function checkListing(input: unknown): Checked<{ title: string; priceCents: number }> {
  const body = isObject(input) ? input : {}
  const title = typeof body['title'] === 'string' ? body['title'].trim() : ''
  const length = [...title].length
  if (length < 3 || length > 80) return { ok: false, error: 'title-invalid' }
  const priceCents = body['priceCents']
  if (typeof priceCents !== 'number' || !Number.isSafeInteger(priceCents) || priceCents <= 0) {
    return { ok: false, error: 'price-invalid' }
  }
  return { ok: true, value: { title, priceCents } }
}
