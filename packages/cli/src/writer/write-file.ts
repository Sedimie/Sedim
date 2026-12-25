import path from 'node:path'
import type { FileToCreate } from '../planning/types'
import { WriteError } from '../shared/errors'
import { exists, readText, writeText } from '../shared/fs'
import { mergeEdits } from './merge-edits'
import { isUntouched, recordStamped, sedimPath } from './stamped'

// creates a new file from a FileToCreate action
// respects the overwriteStrategy — caller must have already resolved 'ask'
// to either 'skip' or 'overwrite' before calling this
// a file the module marks 'skip' belongs to the user: once edited it is kept whatever the caller
// asks, --force included, with the changes of the newer version merged in. Until then a newer version
// replaces it.
export async function writeFile(
  projectRoot: string,
  file: FileToCreate,
  overwriteStrategy: 'skip' | 'overwrite' = 'overwrite',
): Promise<'created' | 'updated' | 'merged' | 'skipped' | 'kept-edited'> {
  const filePath = path.join(projectRoot, file.path)
  const fileExists = await exists(filePath)

  if (fileExists && file.content && (await readText(filePath)) === file.content) {
    await recordStamped(projectRoot, file.path, file.content)
    return 'skipped'
  }

  const keepsEdits = overwriteStrategy === 'skip' || file.overwriteStrategy === 'skip'
  if (fileExists && keepsEdits) {
    if (!file.content) return 'skipped'
    const current = await readText(filePath)
    if (!(await isUntouched(projectRoot, file.path, current))) {
      const merged = await mergeEdits(projectRoot, file.path, current, file.content)
      if (merged.result === 'clean') {
        if (merged.content !== current) await writeText(filePath, merged.content)
        await recordStamped(projectRoot, file.path, file.content)
        return merged.content === current ? 'skipped' : 'merged'
      }
      // the app's own file, such as its database client. Sedim uses it as it is.
      if (
        merged.result === 'no-base' &&
        (file.overwriteStrategy !== 'skip' || !file.path.includes('sedim/'))
      )
        return 'skipped'
      await writeText(sedimPath(projectRoot, 'new', file.path), file.content)
      // from here on it is the user's to combine, and only what later versions change is merged
      await recordStamped(projectRoot, file.path, file.content)
      return 'kept-edited'
    }
  }

  // content must be pre-rendered by the time it reaches the writer
  // if content is missing, the thinker didn't do its job
  if (!file.content) {
    throw new WriteError(
      `No content for file "${file.path}" — template was not rendered`,
      undefined,
      'This is a bug in the module plan-config. Report it.',
    )
  }

  try {
    await writeText(filePath, file.content)
    await recordStamped(projectRoot, file.path, file.content)
    return fileExists ? 'updated' : 'created'
  } catch (err) {
    throw new WriteError(`Failed to write ${file.path}`, err)
  }
}
