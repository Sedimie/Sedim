import { applyConfigOverrides, isSedimInitialised, readSedimConfig } from '../config/index'
import { detect } from '../detector/index'
import { verifyAndOverrideDetection } from '../detector/override'
import { bootstrapFrontendCompanion } from '../frontend/bootstrap'
import type { DetectedContext, InstallPlan, ModuleManifest, SedimConfig } from '../planning/types'
import { readSession, stackOf, writeSession } from '../session/index'
import { ensureProjectRoot } from '../shared/ensure-project'
import * as ui from '../showbaby/index'
import { writeAuditEntry } from '../telemetry/audit-log'
import { logger } from '../telemetry/logger'
import {
  buildPlan,
  getAllManifestFeatures,
  promptModuleFeatures,
  resolveRequestedFeatures,
} from '../thinker/index'
import { loadModuleManifest } from '../thinker/load-module-manifest'
import { loadPlanConfig } from '../thinker/load-plan-config'
import {
  deletedFiles,
  editedFilesNote,
  installedFeatures,
  manualStepsNote,
  mergeFeatures,
  outdatedFiles,
  recordFeatures,
} from '../writer/stamped'
import { migrationNote } from '../writer/own-tables'
import { runContinue } from './continue'
import { runInit } from './init'
import { refreshLinks } from './links'

/** `sedim add auth chat --with totp,headless`: every module takes the features it knows. */
export async function runAddAll(
  modules: string[],
  options: { dryRun?: boolean; force?: boolean; with?: string } = {},
): Promise<void> {
  if (modules.length === 1 && modules[0]) return runAdd(modules[0], options)
  const wanted = options.with
    ?.split(',')
    .map(f => f.trim())
    .filter(Boolean)
  const known = await Promise.all(
    modules.map(async m => getAllManifestFeatures(await loadModuleManifest(m))),
  )
  const unknown = wanted?.filter(f => !known.some(k => k.includes(f))) ?? []
  if (unknown.length > 0) {
    throw new Error(`No feature "${unknown.join('", "')}" in ${modules.join(' or ')}.`)
  }
  for (const [i, module] of modules.entries()) {
    const own = wanted?.filter(f => known[i]?.includes(f)).join(',')
    await runAdd(module, { ...options, with: own || undefined })
  }
}

/** With `upgrade` it takes the installed features to the version of this CLI and leaves the wiring alone. */
export async function runAdd(
  moduleName: string,
  options: { dryRun?: boolean; force?: boolean; with?: string; upgrade?: boolean } = {},
): Promise<void> {
  const command = options.upgrade ? 'upgrade' : 'add'
  ui.showBanner(`${command} ${moduleName}`)
  const start = Date.now()

  const projectRoot = await ensureProjectRoot()
  await logger.info(projectRoot, `${command} ${moduleName} started`, options)

  // ── must be initialised ──────────────────────────────────
  if (ui.isUnattended() && !(await isSedimInitialised(projectRoot))) await runInit()
  if (!(await isSedimInitialised(projectRoot))) {
    ui.showError(new Error('Project not initialised. Run `sedim init` first.'))
    process.exit(1)
  }

  // ── read sedim.config.ts (preferences and overrides) ─────
  let sedimConfig: SedimConfig
  try {
    sedimConfig = await readSedimConfig(projectRoot)
  } catch (err) {
    ui.showError(err)
    process.exit(1)
  }

  // ── check for existing session ───────────────────────────
  const existingSession = await readSession(projectRoot)
  if (existingSession?.moduleName === moduleName && existingSession.status === 'active') {
    // features on the command line are a new order, not the old one
    const resume =
      !options.with &&
      (await ui.confirm(`Found an interrupted session for "${moduleName}". Resume it?`, true))
    if (resume) {
      ui.logInfo('Resuming session automatically...')
      return runContinue(moduleName)
    }
    // user chose not to resume — clear the stale session and start fresh
    const { clearSession } = await import('../session/index.js')
    await clearSession(projectRoot)
  }

  // ── detection ────────────────────────────────────────────
  ui.logSection('Detection')
  const spinner = ui.spinDetecting()

  let ctx: DetectedContext
  try {
    ctx = await detect(projectRoot)
    spinner.stop('Stack detected')
  } catch (err) {
    spinner.stop('Detection failed')
    ui.showError(err)
    process.exit(1)
  }

  ctx = applyConfigOverrides(ctx, sedimConfig)

  ui.showDetectionSummary(ctx)
  ctx = await verifyAndOverrideDetection(ctx)

  // ── no frontend? offer to bootstrap one ──────────────────────
  // This runs before feature selection so the frontend exists when
  // the plan is built (plan-config stamps UI into the frontend).
  if (!ctx.frontend && !options.upgrade) {
    const shouldBootstrap = await ui.showNoFrontendPrompt(ctx)
    if (shouldBootstrap) {
      const result = await bootstrapFrontendCompanion(projectRoot)
      if (result) {
        ctx.frontend = result.frontend
      }
    }
  }

  // ── load manifest ────────────────────────────────────────
  ui.logSection('Module')
  const manifestSpinner = ui.createSpinner(`Fetching ${moduleName} manifest...`)

  let manifest: ModuleManifest
  try {
    manifest = await loadModuleManifest(moduleName)
    manifestSpinner.stop(`${moduleName} manifest loaded`)
  } catch (err) {
    manifestSpinner.stop('Failed to load manifest')
    ui.showError(err)
    process.exit(1)
  }

  // ── feature selection ────────────────────────────────────
  ui.logSection('Configuration')

  const defaultUI = sedimConfig.preferences.ui
  const installed = await installedFeatures(projectRoot, moduleName)
  const requested = options.with
    ?.split(',')
    .map(f => f.trim())
    .filter(Boolean)
  const selectedFeatures = mergeFeatures(
    manifest,
    installed,
    // an upgrade can bring a question that nobody answered yet, and then takes its first answer
    options.upgrade || requested || ui.isUnattended()
      ? resolveRequestedFeatures(manifest, requested ?? [], installed, defaultUI)
      : await promptModuleFeatures(manifest, ctx, { defaultUI }),
  )

  // ── build plan ───────────────────────────────────────────
  ui.logSection('Planning')
  const planSpinner = ui.createSpinner('Building install plan...')

  // load plan config — uses module's own plan-config.ts if available,
  // falls back to generic manifest conversion
  const planConfig = await loadPlanConfig(moduleName, ctx, selectedFeatures)

  // Fail fast for unsupported stacks — don't build a plan we can't use
  const unsupported = (planConfig as unknown as Record<string, unknown>)['_unsupportedReasons'] as
    | string[]
    | undefined
  if (unsupported?.length) {
    planSpinner.stop('Unsupported stack')
    for (const reason of unsupported) {
      ui.logError(reason)
    }
    ui.logError('No files were written.')
    process.exit(1)
  }

  let plan: InstallPlan
  try {
    plan = await buildPlan(ctx, planConfig, selectedFeatures)
    planSpinner.stop('Plan ready')
  } catch (err) {
    planSpinner.stop('Planning failed')
    ui.showError(err)
    process.exit(1)
  }

  if (options.upgrade) {
    const deleted = await deletedFiles(projectRoot)
    plan.filesToCreate = plan.filesToCreate.filter(f => !deleted.has(f.path))
    plan.injectionActions = []
    for (const conflict of plan.conflictActions) if (conflict.level !== 'full') conflict.resolution = 'skip'
    const outdated = await outdatedFiles(projectRoot, plan.filesToCreate)
    if (outdated.length === 0) {
      if (!options.dryRun) await recordFeatures(projectRoot, moduleName, selectedFeatures)
      return ui.logSuccess(`${moduleName} is up to date.`)
    }
    ui.logInfo(
      `${outdated.length} files of ${moduleName} have a newer version:\n${outdated.join('\n')}`,
    )
    if (options.dryRun) {
      process.exitCode = 1
      return
    }
  } else {
    ui.showPlanSummary(plan)
  }

  const isDryRun = options.dryRun ?? sedimConfig.preferences.dryRunByDefault
  if (isDryRun) {
    if (ui.isUnattended()) for (const f of plan.filesToCreate) console.log(f.path)
    ui.logNote('Dry run — no files written.', 'Dry Run')
    ui.showOutro('Dry run complete.')
    return
  }

  // ── resolve pending conflicts before writing ─────────────
  // any conflict still marked pending-user-choice must be resolved
  // before the writer runs — writer only executes, never decides
  const pendingConflicts = plan.conflictActions.filter(c => c.resolution === 'pending-user-choice')

  const blocking = pendingConflicts.filter(c => c.level === 'full')
  if (blocking.length > 0 && !options.force) {
    for (const conflict of blocking) ui.showConflict(conflict)
    ui.logError('No files written. Fix this first, or use --force if you know better.')
    process.exit(1)
  }

  if (pendingConflicts.length > 0 && !options.force) {
    ui.logSection('Conflicts')

    for (const conflict of pendingConflicts) {
      ui.showConflict(conflict)

      const resolution = await ui.select<'skip' | 'overwrite'>(
        `How to handle "${conflict.file}"?`,
        [
          {
            value: 'skip',
            label: 'Keep mine',
            hint: 'changes of Sedim are merged in where yours are not touched',
          },
          { value: 'overwrite', label: 'Overwrite', hint: 'replace with the new version' },
        ],
        'skip',
      )
      conflict.resolution = resolution
    }
  }

  // ── confirm before write ─────────────────────────────────
  const shouldConfirm = sedimConfig.preferences.confirmBeforeWrite
  let proceed = true
  if (shouldConfirm) {
    proceed = await ui.confirm('Apply this plan?', true)
  }
  if (!proceed) {
    // Show the OAuth setup guide when user declines so they know how to get credentials
    const oauthProviders = selectedFeatures.filter(f => f.startsWith('oauth-'))
    const oauthEnvVars = plan.envVarsToAdd.filter(
      e =>
        e.key.startsWith('GOOGLE_') || e.key.startsWith('GITHUB_') || e.key.startsWith('DISCORD_'),
    )
    if (oauthProviders.length > 0 || oauthEnvVars.length > 0) {
      const { showOAuthSetupGuide, showQuickEnvSummary } = await import(
        '../showbaby/oauth-guide.js'
      )
      showOAuthSetupGuide(oauthProviders)
      showQuickEnvSummary(plan.envVarsToAdd)
    }
    ui.showCancel(`No files written — run \`sedim add ${moduleName}\` again when ready.`)
  }

  // ── collect env var values interactively ─────────────────
  // only prompt for vars that aren't already set in .env
  let collectedEnvValues = new Map<string, string>()
  if (plan.envVarsToAdd.length > 0) {
    ui.logSection('Environment Variables')
    // build full config with required/default metadata from planConfig
    const envVarMeta = new Map((planConfig.envVars ?? []).map(v => [v.key, v]))
    const envVarsWithMeta = plan.envVarsToAdd.map(v => ({
      ...v,
      required: envVarMeta.get(v.key)?.required ?? true,
      default: envVarMeta.get(v.key)?.default,
    }))
    const { missingEnvVars } = await import('../writer/update-env.js')
    collectedEnvValues = await ui.collectEnvValues(
      await missingEnvVars(projectRoot, envVarsWithMeta),
    )
  }

  // ── save session before writing ──────────────────────────
  await writeSession(projectRoot, {
    moduleName,
    startedAt: new Date().toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    currentStep: 'writer:start',
    completedSteps: ['detector', 'thinker'],
    selectedOptions: { features: selectedFeatures },
    planSnapshot: plan,
    stack: stackOf(ctx),
    status: 'active',
  })

  // ── apply plan ───────────────────────────────────────────
  ui.logSection('Writing')
  const edited: string[] = []
  const merged: string[] = []
  const changed: string[] = []
  let hasNewTables = false

  const notes: string[] = []
  try {
    await ui.runTasks([
      {
        title: 'Installing dependencies',
        enabled: plan.dependenciesToInstall.length > 0 || plan.devDependenciesToInstall.length > 0,
        task: async () => {
          const { installDependencies } = await import('../shared/package-manager.js')
          if (plan.dependenciesToInstall.length > 0) {
            await installDependencies(plan.dependenciesToInstall, projectRoot, false)
          }
          if (plan.devDependenciesToInstall.length > 0) {
            await installDependencies(plan.devDependenciesToInstall, projectRoot, true)
          }
          return `${plan.dependenciesToInstall.length + plan.devDependenciesToInstall.length} packages installed`
        },
      },
      {
        title: `Stamping ${plan.filesToCreate.length} file${plan.filesToCreate.length !== 1 ? 's' : ''}`,
        task: async () => {
          const { writeFile } = await import('../writer/write-file.js')
          let written = 0
          for (const file of plan.filesToCreate) {
            const conflictAction = plan.conflictActions.find(c => c.file === file.path)
            const strategy = conflictAction?.resolution === 'skip' ? 'skip' : 'overwrite'
            const result = await writeFile(projectRoot, file, strategy)
            if (result === 'kept-edited') edited.push(file.path)
            if (result === 'merged') merged.push(file.path)
            if (result !== 'skipped') changed.push(file.path)
            if (result !== 'kept-edited' && result !== 'skipped') written++
          }
          await recordFeatures(projectRoot, moduleName, selectedFeatures)
          const { finishTables } = await import('../writer/own-tables.js')
          notes.push(...(await finishTables(ctx, plan)))
          hasNewTables = changed.some(p => /\/schema\.(ts|prisma)$/.test(p))
          return `${written} files written, ${plan.filesToCreate.length - written} left as they were`
        },
      },
      {
        title: 'Injecting wiring',
        enabled: plan.injectionActions.length > 0,
        task: async () => {
          const { injectImport } = await import('../writer/inject-imports.js')
          const { injectCode } = await import('../writer/inject-code.js')
          const imports = plan.injectionActions.filter(a => a.type === 'import')
          const code = plan.injectionActions.filter(a => a.type !== 'import')
          for (const action of imports) await injectImport(projectRoot, action.file, action.payload)
          for (const action of code) await injectCode(projectRoot, action)
          return `${plan.injectionActions.length} injection${plan.injectionActions.length !== 1 ? 's' : ''} applied`
        },
      },
      {
        title: 'Updating .env',
        enabled: plan.envVarsToAdd.length > 0,
        task: async () => {
          const { updateEnv } = await import('../writer/update-env.js')
          await updateEnv(projectRoot, plan.envVarsToAdd, collectedEnvValues)
          return `${plan.envVarsToAdd.length} env var${plan.envVarsToAdd.length !== 1 ? 's' : ''} added`
        },
      },
    ])
    notes.push(...(await refreshLinks(ctx, moduleName)))
  } catch (err) {
    ui.showError(err)
    await writeAuditEntry(projectRoot, {
      command,
      module: moduleName,
      status: 'failed',
      error: String(err),
    })
    ui.logWarn('Session preserved — run `sedim continue` to retry.')
    process.exit(1)
  }

  await writeAuditEntry(projectRoot, {
    command,
    module: moduleName,
    filesCreated: plan.filesToCreate.map(f => f.path),
    filesModified: plan.filesToModify.map(f => f.path),
    status: 'success',
  })

  // Clear session properly upon success so it doesn't prompt resume next time
  const { clearSession } = await import('../session/index.js')
  await clearSession(projectRoot)

  for (const note of notes) ui.logInfo(note)
  if (plan.manualSteps && !options.upgrade) ui.logWarn(manualStepsNote(plan.manualSteps))
  if (merged.length > 0)
    ui.logInfo(`Merged the new version into files you had changed:\n${merged.join('\n')}`)
  if (edited.length > 0) ui.logWarn(editedFilesNote(edited))
  if (hasNewTables) ui.logInfo(migrationNote(ctx))
  if (options.upgrade) {
    ui.logSuccess(
      `${moduleName} upgraded. Look at the changes with git diff, then run your tests and sedim check.`,
    )
    return
  }
  ui.showEndReport(plan, Date.now() - start)
  if (!ui.isUnattended()) ui.showOutro(`${moduleName} installed.`)
}
