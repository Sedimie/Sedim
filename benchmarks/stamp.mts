// Installs a module from this checkout into a project, without prompts.
// Same planner and writer as `sedim add`, for the features given here.
// Usage: npx tsx benchmarks/stamp.mts <project> <auth | chat> <feature,feature> [wire]
import path from 'node:path'
import { detect } from '../packages/cli/src/detector/index'
import { buildPlan } from '../packages/cli/src/thinker/index'
import { loadPlanConfig } from '../packages/cli/src/thinker/load-plan-config'
import { injectCode } from '../packages/cli/src/writer/inject-code'
import { injectImport } from '../packages/cli/src/writer/inject-imports'
import { writeFile } from '../packages/cli/src/writer/write-file'

const [root, moduleName, list, wire] = process.argv.slice(2)
if (!root || !moduleName || !list) throw new Error('usage: stamp.mts <project> <module> <features> [wire]')

const features = list.split(',')
const ctx = await detect(path.resolve(root))
const config = await loadPlanConfig(moduleName, ctx, features)
if (config._unsupportedReasons) throw new Error(config._unsupportedReasons.join('\n'))
const plan = await buildPlan(ctx, config, features)
for (const file of plan.filesToCreate) await writeFile(ctx.projectRoot, file, 'skip')
if (wire) for (const a of plan.injectionActions) a.type === 'import' ? await injectImport(ctx.projectRoot, a.file, a.payload) : await injectCode(ctx.projectRoot, a)
console.log(JSON.stringify({ framework: ctx.framework.value, orm: ctx.orm.value, db: ctx.db.value,
  files: plan.filesToCreate.map(f => f.path), deps: plan.dependenciesToInstall }, null, 1))
