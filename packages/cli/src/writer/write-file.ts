import path from 'node:path'
import type { FileToCreate } from '../planning/types'
import { SEDIM_DIR } from '../shared/constants'
import { WriteError } from '../shared/errors'
import { exists, readText, writeText } from '../shared/fs'
import { isUntouched, recordStamped } from './stamped'

// creates a new file from a FileToCreate action
// respects the overwriteStrategy — caller must have already resolved 'ask'
// to either 'skip' or 'overwrite' before calling this
// a file the module marks 'skip' belongs to the user: once edited it is kept whatever the caller
// asks, --force included. Until then a newer version replaces it.
export async function writeFile(
  projectRoot: string,
  file: FileToCreate,
  overwriteStrategy: 'skip' | 'overwrite' = 'overwrite',
): Promise<'created' | 'updated' | 'skipped' | 'kept-edited'> {
  const filePath = path.join(projectRoot, file.path)
  const fileExists = await exists(filePath)

  if (fileExists && file.content && (await readText(filePath)) === file.content) return 'skipped'

  if (fileExists && file.overwriteStrategy === 'skip' && file.content) {
    const current = await readText(filePath)
    if (!(await isUntouched(projectRoot, file.path, current))) {
      // the app's own file, such as its database client. Sedim uses it as it is.
      if (!file.path.includes('sedim/')) return 'skipped'
      await writeText(path.join(projectRoot, SEDIM_DIR, 'new', file.path), file.content)
      return 'kept-edited'
    }
  } else if (fileExists && (overwriteStrategy === 'skip' || file.overwriteStrategy === 'skip')) {
    return 'skipped'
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
