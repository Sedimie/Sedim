// src/sedim/chat/files.ts
// Where the bytes of attachments are kept. Who may read them is checked in service.ts.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface FileStore {
  save(id: string, bytes: Uint8Array): Promise<void>
  /** Null if it is gone. */
  read(id: string): Promise<Uint8Array | null>
  remove(id: string): Promise<void>
}

/**
 * Keeps files in a folder. For one server with a disk that stays. Several servers and serverless hosts
 * need a store they share, such as S3: AGENTS.md has one.
 */
export class DiskFiles implements FileStore {
  constructor(private dir: string) {}

  async save(id: string, bytes: Uint8Array): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    await writeFile(path.join(this.dir, '.gitignore'), '*\n')
    await writeFile(path.join(this.dir, id), bytes)
  }
  async read(id: string): Promise<Uint8Array | null> {
    return readFile(path.join(this.dir, id)).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      throw err
    })
  }
  async remove(id: string): Promise<void> {
    await rm(path.join(this.dir, id), { force: true })
  }
}
