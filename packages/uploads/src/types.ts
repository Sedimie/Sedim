// src/sedim/uploads/types.ts

/** What is known about a file. Its bytes are in the store. */
export interface UploadedFile {
  id: string
  ownerId: string
  /** One of the names in kinds.ts. */
  kind: string
  name: string
  /** What the browser said it is. Nobody checked. */
  type: string
  size: number
  /**
   * `pending` until the bytes have arrived. Rows of `removed` files stay for a day, because an address to
   * upload to may still work, and then the bytes have to be removed again.
   */
  state: 'pending' | 'ready' | 'removed'
  createdAt: Date
}

/** A store that browsers reach by themselves, with addresses that work for a short time. */
export interface DirectStore {
  /** Null if it is not there. */
  size(id: string): Promise<number | null>
  putUrl(id: string, size: number): Promise<{ url: string; headers: Record<string, string> }>
  getUrl(id: string, as: { type: string; disposition: string }): Promise<string>
}

export interface UploadsDb {
  add(file: UploadedFile): Promise<void>
  find(id: string): Promise<UploadedFile | null>
  /** The finished files of one person, the newest first. */
  list(ownerId: string, limit: number, options: { kind?: string | undefined; before?: { createdAt: Date; id: string } | undefined }): Promise<UploadedFile[]>
  /** `files` counts every row, `bytes` only what is not removed. */
  usage(ownerId: string): Promise<{ files: number; bytes: number }>
  /** From pending to ready, and never from removed. */
  finish(id: string): Promise<void>
  /** Marks as removed and forgets the name. */
  discard(which: { id: string } | { ownerId: string } | { unfinishedBefore: Date }): Promise<void>
  listRemoved(which: { ownerId: string } | { createdBefore: Date; limit: number }): Promise<UploadedFile[]>
  delete(id: string): Promise<void>
}
