import fs from 'node:fs/promises'
import path from 'node:path'
import type { ModuleManifest } from '../planning/types'
import { CLI_VERSION } from '../shared/constants'
import { RegistryError } from '../shared/errors'
import { exists, readJSON } from '../shared/fs'
import { registryRoot } from '../shared/module-files'

export async function loadModuleManifest(moduleName: string): Promise<ModuleManifest> {
  const file = path.join(registryRoot(), moduleName, 'latest.json')
  if (await exists(file)) return readJSON<ModuleManifest>(file)

  const known = await fs.readdir(registryRoot()).catch(() => [])
  throw new RegistryError(
    `Sedim ${CLI_VERSION} has no module "${moduleName}". It has: ${known.join(', ')}`,
    undefined,
    'Newer modules come with newer versions: npm install -g @sedim/cli@latest',
  )
}
