import { createHash } from 'node:crypto'
import path from 'node:path'
import type { ModuleManifest } from '../planning/types'
import { CLI_VERSION, SEDIM_DIR } from '../shared/constants'
import { exists, readJSON, readText, writeJSON, writeText } from '../shared/fs'

// .sedim/stamped.json: what Sedim wrote here, so a later run can tell its own files from edited ones.
interface Stamped {
  features: Record<string, string[]>
  /** The Sedim version that last wrote each module. */
  versions: Record<string, string>
  files: Record<string, string>
}

const file = (projectRoot: string) => path.join(projectRoot, SEDIM_DIR, 'stamped.json')

async function read(projectRoot: string): Promise<Stamped> {
  const empty: Stamped = { features: {}, versions: {}, files: {} }
  if (!(await exists(file(projectRoot)))) return empty
  // unreadable means unknown, and then every file counts as edited
  return { ...empty, ...(await readJSON<Partial<Stamped>>(file(projectRoot)).catch(() => ({}))) }
}

/** A file of a frontend next to the project starts with ../, which must not lead out of .sedim. */
export const sedimPath = (projectRoot: string, folder: 'base' | 'new', filePath: string) =>
  path.join(projectRoot, SEDIM_DIR, folder, filePath.replaceAll('../', '_up/'))

/** What Sedim wrote last, to merge a newer version into an edited file. .txt keeps linters and compilers out. */
export const basePath = (projectRoot: string, filePath: string) =>
  sedimPath(projectRoot, 'base', `${filePath}.txt`)

const hash = (content: string) =>
  createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex')

export async function recordStamped(
  projectRoot: string,
  filePath: string,
  content: string,
): Promise<void> {
  const stamped = await read(projectRoot)
  stamped.files[filePath] = hash(content)
  await writeText(basePath(projectRoot, filePath), content)
  // stamped.json and base/ belong in git, so an upgrade works for the whole team
  const ignore = path.join(projectRoot, SEDIM_DIR, '.gitignore')
  if (!(await exists(ignore))) await writeText(ignore, 'new/\nlogs/\nsession.json\naudit.json\n')
  await writeJSON(file(projectRoot), stamped)
}

/** True if the file is exactly what Sedim wrote, so replacing it loses nothing. */
export async function isUntouched(
  projectRoot: string,
  filePath: string,
  content: string,
): Promise<boolean> {
  return (await read(projectRoot)).files[filePath] === hash(content)
}

export async function recordFeatures(
  projectRoot: string,
  moduleName: string,
  features: string[],
): Promise<void> {
  const stamped = await read(projectRoot)
  stamped.features[moduleName] = features
  stamped.versions[moduleName] = CLI_VERSION
  await writeJSON(file(projectRoot), stamped)
}

export async function installedFeatures(
  projectRoot: string,
  moduleName: string,
): Promise<string[]> {
  return (await read(projectRoot)).features[moduleName] ?? []
}

export async function installedModules(projectRoot: string): Promise<Record<string, string>> {
  const { features, versions } = await read(projectRoot)
  return Object.fromEntries(Object.keys(features).map(m => [m, versions[m] ?? 'unknown']))
}

/** The files whose Sedim version changed since it wrote them, and new ones. */
export async function outdatedFiles(
  projectRoot: string,
  files: { path: string; content?: string }[],
): Promise<string[]> {
  const stamped = (await read(projectRoot)).files
  const outdated: string[] = []
  for (const { path: p, content } of files) {
    if (content === undefined) continue
    const known = stamped[p]
    // not recorded but there: the app's own file, such as its database client
    if (known ? known !== hash(content) : !(await exists(path.join(projectRoot, p))))
      outdated.push(p)
  }
  return outdated
}

/** Files Sedim wrote and the user deleted. An upgrade does not bring them back. */
export async function deletedFiles(projectRoot: string): Promise<Set<string>> {
  const deleted = new Set<string>()
  for (const p of Object.keys((await read(projectRoot)).files))
    if (!(await exists(path.join(projectRoot, p)))) deleted.add(p)
  return deleted
}

/** Versions before 1.1 kept no record, so the module's folder counts too. */
export async function isInstalled(
  projectRoot: string,
  srcDir: string | null,
  moduleName: string,
): Promise<boolean> {
  return (
    (await installedFeatures(projectRoot, moduleName)).length > 0 ||
    exists(path.join(projectRoot, srcDir ?? '', 'sedim', moduleName))
  )
}

/** False when the file is new, up to date, or unchanged since Sedim wrote it. */
export async function wouldLoseEdits(
  projectRoot: string,
  filePath: string,
  content: string,
): Promise<boolean> {
  const full = path.join(projectRoot, filePath)
  if (!(await exists(full))) return false
  const current = await readText(full)
  return current !== content && !(await isUntouched(projectRoot, filePath, current))
}

/**
 * Adding a feature must not remove the ones already installed. Groups with several answers are
 * joined. In groups with one answer, such as the UI style, the new answer wins.
 */
export function mergeFeatures(
  manifest: ModuleManifest,
  installed: string[],
  selected: string[],
): string[] {
  const kept = Object.entries(manifest.features).flatMap(([group, options = []]) => {
    const before = installed.filter(f => (options as string[]).includes(f))
    const type = manifest.featureMeta?.[group]?.type
    const answered = selected.some(f => (options as string[]).includes(f))
    return type === 'select' && answered ? [] : before
  })
  return [...new Set([...kept, ...selected])]
}

export const manualStepsNote = (lines: string[]) =>
  `Sedim did not find the file that starts your app. Add this there yourself, nothing works before:\n${lines.map(l => `  ${l}`).join('\n')}`

export function editedFilesNote(files: string[]): string {
  return [
    'These files have changes of yours that Sedim could not merge, so they were kept. The Sedim versions are in .sedim/new:',
    ...files.map(f => `  git diff --no-index ${f} ${sedimPath('', 'new', f)}`),
    'Bring over what you need now, or new features may not work. Sedim does not tell you about these changes again.',
  ].join('\n')
}
