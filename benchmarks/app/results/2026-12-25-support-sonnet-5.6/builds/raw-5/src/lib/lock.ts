let tail: Promise<unknown> = Promise.resolve()

/**
 * Runs one task at a time. With a single server process this makes "check, then write"
 * sequences safe. Do not call it from inside itself, and keep slow work outside.
 */
export function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const result = tail.then(task)
  tail = result.catch(() => {})
  return result
}
