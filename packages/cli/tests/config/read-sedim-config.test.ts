import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isSedimInitialised, readSedimConfig } from '../../src/config/read-sedim-config'
import { DetectionError } from '../../src/shared/errors'
import { writeSedimConfig } from '../../src/config/write-sedim-config'
import { SEDIM_CONFIG_FILE } from '../../src/shared/constants'

describe('readSedimConfig & isSedimInitialised', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sedim-test-read-config-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('detects when sedim is not initialised', async () => {
    const isInit = await isSedimInitialised(tmpDir)
    expect(isInit).toBe(false)
  })

  it('detects when sedim is initialised via sedim.config.ts existence', async () => {
    await fs.writeFile(path.join(tmpDir, SEDIM_CONFIG_FILE), 'export default {}')
    const isInit = await isSedimInitialised(tmpDir)
    expect(isInit).toBe(true)
  })

  const init = async () => {
    await writeSedimConfig(tmpDir, {
      framework: 'express',
      orm: 'prisma',
      db: 'postgres',
      language: 'typescript',
      moduleSystem: 'esm',
      sourceStructure: { srcDir: 'src', apiDir: null, routeEntrypoints: ['src/app.ts'] },
      preferences: { ui: 'headless', confirmBeforeWrite: true, dryRunByDefault: false },
      overrides: {},
      generatedAt: "it's 'quoted'",
    })
  }
  const edit = async (from: string, to: string) => {
    const file = path.join(tmpDir, SEDIM_CONFIG_FILE)
    const text = await fs.readFile(file, 'utf8')
    expect(text).toContain(from)
    await fs.writeFile(file, text.replace(from, to))
  }

  it('reads back what init wrote, with no overrides', async () => {
    await init()
    const config = await readSedimConfig(tmpDir)
    expect(config.framework).toBe('express')
    expect(config.generatedAt).toBe("it's 'quoted'")
    expect(config.overrides).toEqual({})
  })

  it('turns edits to sedim.config.ts into overrides', async () => {
    await init()
    await edit("orm: 'prisma'", "orm: 'drizzle'")
    await edit("srcDir: 'src'", "srcDir: 'server'")
    await edit("ui: 'headless'", "ui: 'tailwind'")
    const config = await readSedimConfig(tmpDir)
    expect(config.overrides).toEqual({
      orm: 'drizzle',
      structure: { srcDir: 'server', routeEntrypoints: ['src/app.ts'] },
    })
    expect(config.preferences.ui).toBe('tailwind')
  })

  it('rejects invalid values and code instead of ignoring them', async () => {
    await init()
    await edit("orm: 'prisma'", "orm: 'typeorm'")
    await expect(readSedimConfig(tmpDir)).rejects.toThrow(/Invalid orm/)
    await edit("orm: 'typeorm'", 'orm: process.env.ORM')
    await expect(readSedimConfig(tmpDir)).rejects.toThrow(/plain values/)
  })

  it('throws DetectionError if the config is missing', async () => {
    await expect(readSedimConfig(tmpDir)).rejects.toThrow(DetectionError)
  })
})
