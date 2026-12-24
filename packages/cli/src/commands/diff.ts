import path from 'node:path'
import { applyConfigOverrides, isSedimInitialised, readSedimConfig } from '../config/index'
import { detect } from '../detector/index'
import type { DetectedContext, InstallPlan, ModuleManifest } from '../planning/types'
import { ensureProjectRoot } from '../shared/ensure-project'
import { exists, readText } from '../shared/fs'
import * as ui from '../showbaby/index'
import { buildPlan } from '../thinker/index'
import { loadModuleManifest } from '../thinker/load-module-manifest'
import { loadPlanConfig } from '../thinker/load-plan-config'
import { applyInjection } from '../writer/inject-code'
import { installedFeatures } from '../writer/stamped'

export async function runDiff(moduleName: string): Promise<void> {
  ui.showIntro(`diff ${moduleName}`)

  const projectRoot = await ensureProjectRoot()

  if (!(await isSedimInitialised(projectRoot))) {
    ui.showError(new Error('Run `sedim init` first.'))
    process.exit(1)
  }

  let ctx: DetectedContext
  const spinner = ui.spinDetecting()
  try {
    ctx = applyConfigOverrides(await detect(projectRoot), await readSedimConfig(projectRoot))
    spinner.stop('Stack detected')
  } catch (err) {
    spinner.stop('Detection failed')
    ui.showError(err)
    process.exit(1)
  }

  let manifest: ModuleManifest
  try {
    manifest = await loadModuleManifest(moduleName)
  } catch (err) {
    ui.showError(err)
    process.exit(1)
  }

  const features = await installedFeatures(projectRoot, moduleName)
  let plan: InstallPlan
  try {
    const planConfig = await loadPlanConfig(moduleName, manifest, ctx, features)
    plan = await buildPlan(ctx, planConfig, features)
  } catch (err) {
    ui.showError(err)
    process.exit(1)
  }

  ui.logSection('File Diffs')

  // ── modified files ─────────────────────────────────────────
  const diffTargets: Array<{ path: string; before: string; after: string }> = []

  for (const file of plan.filesToModify) {
    const filePath = path.join(projectRoot, file.path)
    if (await exists(filePath)) {
      const before = await readText(filePath)
      const injections = plan.injectionActions.filter(a => a.file === file.path)
      let after = before
      for (const injection of injections) {
        try {
          after = applyInjection(after, injection)
        } catch {
          ui.logWarn(
            `Could not simulate injection in ${file.path} for diff preview (anchor not found)`,
          )
        }
      }
      diffTargets.push({ path: file.path, before, after })
    }
  }

  for (const file of plan.filesToCreate) {
    if (file.content) {
      const filePath = path.join(projectRoot, file.path)
      const before = (await exists(filePath)) ? await readText(filePath) : ''
      if (before !== file.content)
        diffTargets.push({ path: file.path, before, after: file.content })
    } else {
      ui.logInfo(`+ ${file.path} (new file — content generated at write time)`)
    }
  }

  if (diffTargets.length > 0) {
    await ui.showDiffs(diffTargets)
  }

  ui.showOutro('No files written — this was a diff preview only.')
}
