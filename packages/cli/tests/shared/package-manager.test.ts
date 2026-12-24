import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { detectPackageManager } from '../../src/shared/package-manager'

it.each([
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['pnpm-lock.yaml', 'pnpm'],
])('%s means %s', (lockfile, manager) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sedim-pm-'))
  fs.writeFileSync(path.join(dir, lockfile), '')
  expect(detectPackageManager(dir)).toBe(manager)
  fs.rmSync(dir, { recursive: true })
})
