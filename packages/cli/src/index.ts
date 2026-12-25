#!/usr/bin/env node
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Command } from 'commander'
import { runAddAll } from './commands/add'
import { runCheck } from './commands/check'
import { runContinue } from './commands/continue'
import { runDiff } from './commands/diff'
import { runDoctor } from './commands/doctor'
import { runInit } from './commands/init'
import { runPlan } from './commands/plan'
import { runUpgrade } from './commands/upgrade'
import { CLI_VERSION } from './shared/constants'
import * as ui from './showbaby/index'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export function createProgram(): Command {
  const program = new Command()

  program
    .name('sedim')
    .description('Install complete features, not dependencies.')
    .version(CLI_VERSION)
    .option(
      '--cwd <path>',
      'Run as if sedim was started in <path> instead of the current directory',
    )
    .option('-y, --yes', 'Ask nothing and use the defaults. Automatic when there is no terminal')
    .hook('preAction', (thisCommand, actionCommand) => {
      const opts = thisCommand.opts()
      ui.setUnattended(Boolean(opts.yes || actionCommand.opts().yes || !process.stdin.isTTY))
      if (opts.cwd) {
        const cwd = path.isAbsolute(opts.cwd) ? opts.cwd : path.resolve(process.cwd(), opts.cwd)
        process.chdir(cwd)
      }
    })

  program
    .command('init')
    .description('Detect your stack and initialise sedim in this project')
    .option('-f, --force', 'Reinitialise even if already set up')
    .action(async opts => {
      await runInit({ force: opts.force }).catch(handleTopLevelError)
    })

  program
    .command('add <modules...>')
    .description('Install one or more modules into your project')
    .option('--with <features>', 'What to install, separated by commas, instead of being asked')
    .option('-y, --yes', 'Ask nothing and use the defaults')
    .option('--dry-run', 'Preview the plan without writing any files')
    .option('-f, --force', 'Skip conflict checks. Stamped files you own are still kept')
    .action(async (modules, opts) => {
      await runAddAll(modules, { dryRun: opts.dryRun, force: opts.force, with: opts.with }).catch(
        handleTopLevelError,
      )
    })

  program
    .command('check')
    .description('Start your app and test every feature of the installed modules in it')
    .action(async () => {
      await runCheck().catch(handleTopLevelError)
    })

  program
    .command('upgrade [modules...]')
    .description('Bring installed modules to the version of this CLI and keep your changes')
    .option('--check', 'Only list the files with a newer version, and exit with 1 if there are any')
    .action(async (modules, opts) => {
      await runUpgrade(modules, { check: opts.check }).catch(handleTopLevelError)
    })

  program
    .command('continue [module]')
    .description('Resume an interrupted module install')
    .action(async module => {
      await runContinue(module).catch(handleTopLevelError)
    })

  program
    .command('doctor')
    .description('Validate your setup and diagnose common issues')
    .action(async () => {
      await runDoctor().catch(handleTopLevelError)
    })

  program
    .command('plan <module>')
    .description('Compute and preview the install plan without writing files')
    .action(async module => {
      await runPlan(module).catch(handleTopLevelError)
    })

  program
    .command('diff <module>')
    .description('Show per-file diffs of what a module install would change')
    .action(async module => {
      await runDiff(module).catch(handleTopLevelError)
    })

  return program
}

export function handleTopLevelError(err: unknown): void {
  ui.showError(err)
  process.exit(1)
}

if (!process.env['VITEST']) {
  createProgram().parse()
}
