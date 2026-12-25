import { mkdir, mkdtemp, readFile, rm, writeFile as write } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ModuleManifest } from '../../src/planning/types'
import { detect } from '../../src/detector/index'
import { deletedFiles, installedFeatures, installedModules, isInstalled, mergeFeatures, outdatedFiles, recordFeatures, wouldLoseEdits } from '../../src/writer/stamped'
import { writeFile } from '../../src/writer/write-file'

let dir: string
beforeEach(async () => void (dir = await mkdtemp(path.join(tmpdir(), 'sedim-stamped-'))))
afterEach(() => rm(dir, { recursive: true, force: true }))

const file = (content: string) => ({ path: 'src/sedim/auth/a.ts', templateKey: 'x/a', content, overwriteStrategy: 'skip' as const })
const onDisk = (p = 'src/sedim/auth/a.ts') => readFile(path.join(dir, p), 'utf8')

describe('running add again', () => {
  it('updates a file the user never touched', async () => {
    await writeFile(dir, file('v1'))
    expect(await writeFile(dir, file('v2'), 'skip')).toBe('updated')
    expect(await onDisk()).toBe('v2')
    expect(await writeFile(dir, file('v2'))).toBe('skipped')
  })

  it('keeps an edited file, --force included, and puts the new version next to it', async () => {
    await writeFile(dir, file('v1'))
    await write(path.join(dir, 'src/sedim/auth/a.ts'), 'v1 with my change')
    expect(await writeFile(dir, file('v2'), 'overwrite')).toBe('kept-edited')
    expect(await onDisk()).toBe('v1 with my change')
    expect(await onDisk('.sedim/new/src/sedim/auth/a.ts')).toBe('v2')
  })

  it('counts a conflict as settled, and merges the versions after it', async () => {
    const next = (first: string) => file(`${first}\na\nb\nc\nend\n`)
    await writeFile(dir, next('v1'))
    await write(path.join(dir, 'src/sedim/auth/a.ts'), 'mine\na\nb\nc\nend\n')
    expect(await writeFile(dir, next('v2'))).toBe('kept-edited')
    expect(await outdatedFiles(dir, [next('v2')])).toEqual([])
    expect(await writeFile(dir, file('v2\na\nb\nc\nnew end\n'))).toBe('merged')
    expect(await onDisk()).toBe('mine\na\nb\nc\nnew end\n')
    await write(path.join(dir, 'src/sedim/auth/a.ts'), next('v4').content)
    expect(await writeFile(dir, next('v4'))).toBe('skipped')
    expect(await outdatedFiles(dir, [next('v4')])).toEqual([])
  })

  it('keeps its copies inside .sedim for a frontend next to the project', async () => {
    const web = path.join(dir, 'apps/api')
    await writeFile(web, { ...file('v1'), path: '../../web/a.ts' })
    expect(await readFile(path.join(web, '.sedim/base/_up/_up/web/a.ts.txt'), 'utf8')).toBe('v1')
  })

  it('merges a newer version into an edited file, and does it once', async () => {
    const lines = (first: string, last: string) => [first, 'a', 'b', 'c', 'd', last, ''].join('\n')
    await writeFile(dir, file(lines('v1', 'end')))
    await write(path.join(dir, 'src/sedim/auth/a.ts'), lines('v1', 'my end'))
    expect(await writeFile(dir, file(lines('v2', 'end')))).toBe('merged')
    expect(await onDisk()).toBe(lines('v2', 'my end'))
    expect(await writeFile(dir, file(lines('v2', 'end')))).toBe('skipped')
    // still counted as edited, so the next version is merged too
    expect(await writeFile(dir, file(lines('v3', 'end')))).toBe('merged')
    expect(await onDisk()).toBe(lines('v3', 'my end'))
  })

  it('merges into files with Windows line endings and keeps them', async () => {
    await writeFile(dir, file('v1\na\nb\nc\nend\n'))
    await write(path.join(dir, 'src/sedim/auth/a.ts'), 'v1\r\na\r\nb\r\nc\r\nmine\r\n')
    expect(await writeFile(dir, file('v2\na\nb\nc\nend\n'))).toBe('merged')
    expect(await onDisk()).toBe('v2\r\na\r\nb\r\nc\r\nmine\r\n')
  })

  it('merges into a file that is normally asked about, such as rules.ts', async () => {
    const rules = (content: string) => ({ ...file(content), overwriteStrategy: 'ask' as const })
    await writeFile(dir, rules('v1\na\nb\nc\nend\n'))
    await write(path.join(dir, 'src/sedim/auth/a.ts'), 'v1\na\nb\nc\nmy rule\n')
    expect(await writeFile(dir, rules('v2\na\nb\nc\nend\n'), 'skip')).toBe('merged')
    expect(await onDisk()).toBe('v2\na\nb\nc\nmy rule\n')
  })

  it('knows what is outdated, what was deleted, and the version of each module', async () => {
    await writeFile(dir, file('v1'))
    expect(await outdatedFiles(dir, [file('v1')])).toEqual([])
    await write(path.join(dir, 'src/sedim/auth/a.ts'), 'mine')
    expect(await outdatedFiles(dir, [file('v1')])).toEqual([])
    expect(await outdatedFiles(dir, [file('v2'), { path: 'src/new.ts', content: '' }])).toEqual(['src/sedim/auth/a.ts', 'src/new.ts'])
    await write(path.join(dir, 'own.ts'), 'their own')
    expect(await outdatedFiles(dir, [{ path: 'own.ts', content: 'x' }])).toEqual([])
    await rm(path.join(dir, 'src/sedim/auth/a.ts'))
    expect([...(await deletedFiles(dir))]).toEqual(['src/sedim/auth/a.ts'])
    await recordFeatures(dir, 'auth', ['totp'])
    expect(Object.keys(await installedModules(dir))).toEqual(['auth'])
  })

  it('treats files from before it kept track as edited', async () => {
    await writeFile(dir, file('v1'))
    await rm(path.join(dir, '.sedim'), { recursive: true })
    expect(await writeFile(dir, file('v2'))).toBe('kept-edited')
    expect(await onDisk()).toBe('v1')
  })

  it('adds new features to the installed ones, but replaces a single choice', async () => {
    const manifest = {
      features: { providers: ['email-password', 'totp'], ui: ['headless', 'tailwind'] },
      featureMeta: { providers: { type: 'multiselect' }, ui: { type: 'select' } },
    } as unknown as ModuleManifest
    await recordFeatures(dir, 'auth', ['email-password', 'headless'])
    const before = await installedFeatures(dir, 'auth')
    expect(mergeFeatures(manifest, before, ['totp', 'tailwind']).sort()).toEqual(['email-password', 'tailwind', 'totp'])
    expect(mergeFeatures(manifest, before, ['totp']).sort()).toEqual(['email-password', 'headless', 'totp'])
  })

  it('asks only about files that would lose an edit', async () => {
    expect(await wouldLoseEdits(dir, 'src/sedim/auth/a.ts', 'v1')).toBe(false)
    await writeFile(dir, file('v1'))
    expect(await wouldLoseEdits(dir, 'src/sedim/auth/a.ts', 'v2')).toBe(false)
    await write(path.join(dir, 'src/sedim/auth/a.ts'), 'mine')
    expect(await wouldLoseEdits(dir, 'src/sedim/auth/a.ts', 'v2')).toBe(true)
  })

  it('does not take its own auth for another library', async () => {
    await write(path.join(dir, 'package.json'), '{"dependencies":{"jose":"1"}}')
    await mkdir(path.join(dir, 'src'), { recursive: true })
    expect((await detect(dir)).conflicts.existingAuthDetected).toBe(true)
    await recordFeatures(dir, 'auth', ['email-password'])
    expect((await detect(dir)).conflicts).toMatchObject({ existingAuthDetected: false, signals: [] })
  })

  it('knows installs from before there was a record', async () => {
    expect(await isInstalled(dir, 'src', 'auth')).toBe(false)
    await mkdir(path.join(dir, 'src/sedim/auth'), { recursive: true })
    expect(await isInstalled(dir, 'src', 'auth')).toBe(true)
  })
})
