import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { exists, readText, writeText } from '../shared/fs'
import { basePath } from './stamped'

type Merge = { result: 'clean'; content: string } | { result: 'conflict' | 'no-base' }

/** Puts what changed between two Sedim versions into the user's edited file, the way git merges. */
export async function mergeEdits(
  projectRoot: string,
  filePath: string,
  mine: string,
  next: string,
): Promise<Merge> {
  const base = basePath(projectRoot, filePath)
  if (!(await exists(base))) return { result: 'no-base' }
  const windows = mine.includes('\r\n')
  const dir = await mkdtemp(path.join(tmpdir(), 'sedim-merge-'))
  try {
    const versions = { mine, base: await readText(base), next }
    for (const [name, content] of Object.entries(versions))
      await writeText(path.join(dir, name), content.replace(/\r\n/g, '\n'))
    // it exits with the number of conflicts. Without git nothing can be merged, which counts as one
    const content = await new Promise<string | null>(resolve =>
      execFile(
        'git',
        ['merge-file', '-p', 'mine', 'base', 'next'],
        { cwd: dir, maxBuffer: 1 << 26 },
        (err, stdout) => resolve(err ? null : stdout),
      ),
    )
    if (content === null) return { result: 'conflict' }
    return { result: 'clean', content: windows ? content.replace(/\n/g, '\r\n') : content }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
