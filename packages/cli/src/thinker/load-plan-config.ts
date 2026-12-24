import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DetectedContext, PlanConfig } from '../planning/types'
import { RegistryError } from '../shared/errors.js'
import { packagesRoot } from '../shared/module-files'

// Runs create<Module>PlanConfig from packages/<module>/planConfig/plan-config.js,
// which is the compiled form of the module's src/plan-config.ts.
export async function loadPlanConfig(
  moduleName: string,
  ctx: DetectedContext,
  selectedFeatures: string[],
): Promise<PlanConfig> {
  const file = path.join(packagesRoot(), moduleName, 'planConfig/plan-config.js')
  const fnName = `create${moduleName.charAt(0).toUpperCase()}${moduleName.slice(1)}PlanConfig`
  const mod = await import(pathToFileURL(file).href)
  if (typeof mod[fnName] !== 'function') {
    throw new RegistryError(`Module "${moduleName}" does not export ${fnName}`)
  }
  return mod[fnName]({ ...ctx, supports: ['feature-blocks'] }, selectedFeatures)
}
