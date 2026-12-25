import { CLI_VERSION } from '../shared/constants'
import { ensureProjectRoot } from '../shared/ensure-project'
import * as ui from '../showbaby/index'
import { installedModules } from '../writer/stamped'
import { runAdd } from './add'

/** The CLI carries the module code of its own version, so `npx @sedim/cli@<version> upgrade` picks the version. */
export async function runUpgrade(
  modules: string[],
  options: { check?: boolean } = {},
): Promise<void> {
  const installed = await installedModules(await ensureProjectRoot())
  const wanted = modules.length > 0 ? modules : Object.keys(installed)
  const unknown = wanted.filter(m => !installed[m])
  if (wanted.length === 0 || unknown.length > 0) {
    throw new Error(
      `No record of ${unknown.join(', ') || 'a module'} in .sedim/stamped.json. If it was installed before version 1.1, run \`sedim add <module> --with <its features>\` once.`,
    )
  }
  for (const module of wanted) {
    ui.logInfo(`${module}: installed with ${installed[module]}, this is ${CLI_VERSION}`)
    await runAdd(module, { upgrade: true, dryRun: options.check ?? false })
  }
}
