import { mkdir, mkdtemp, readFile, rm, writeFile as write } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ModuleManifest } from '../../src/planning/types'
import { detect } from '../../src/detector/index'
import { installedFeatures, isInstalled, mergeFeatures, recordFeatures, wouldLoseEdits } from '../../src/writer/stamped'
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
