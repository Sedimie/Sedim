export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** A string field from a JSON body; anything else is bad input. */
export function field(body: unknown, name: string, max = 512): string {
  const value = (body as Record<string, unknown> | undefined)?.[name]
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new HttpError(400, `invalid ${name}`)
  }
  return value
}
