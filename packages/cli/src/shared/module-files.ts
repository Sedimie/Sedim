import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

function isSedimRepo(packagesDir: string): boolean {
  try {
    return (
      JSON.parse(fs.readFileSync(path.join(packagesDir, 'cli/package.json'), 'utf8')).name ===
      '@sedim/cli'
    )
  } catch {
    return false
  }
}

/**
 * The folder with the modules. The published CLI carries its own copy (see tsup.config.ts), so one
 * CLI version always installs the same code, offline too. Inside this repository it is packages/.
 */
export function packagesRoot(): string {
  if (process.env['SEDIM_LOCAL_PATH']) return path.resolve(process.env['SEDIM_LOCAL_PATH'])

  const bundled = path.join(here, 'modules/packages')
  if (fs.existsSync(bundled)) return bundled

  // Only this repository. A user's own monorepo can have a packages/auth too.
  let cur = here
  while (cur !== path.dirname(cur)) {
    const packagesDir = path.join(cur, 'packages')
    if (isSedimRepo(packagesDir)) return packagesDir
    cur = path.dirname(cur)
  }
  return bundled
}

export const registryRoot = (): string => path.join(packagesRoot(), '../registry')
