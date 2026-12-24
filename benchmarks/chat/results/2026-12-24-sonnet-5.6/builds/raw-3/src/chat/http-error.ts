/** Thrown anywhere in a request, and answered as `{ error }` with this status. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}
