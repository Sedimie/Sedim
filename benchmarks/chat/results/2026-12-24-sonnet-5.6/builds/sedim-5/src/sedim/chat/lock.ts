// src/sedim/chat/lock.ts
// Runs tasks with the same key one after the other. Only works within one server process.

export function createLock() {
  const tails = new Map<string, Promise<unknown>>()

  return async function locked<T>(key: string, task: () => Promise<T>): Promise<T> {
    const result = (tails.get(key) ?? Promise.resolve()).then(task)
    // a failed task must not stop the ones behind it
    const tail = result.catch(() => {})
    tails.set(key, tail)
    try {
      return await result
    } finally {
      if (tails.get(key) === tail) tails.delete(key)
    }
  }
}
