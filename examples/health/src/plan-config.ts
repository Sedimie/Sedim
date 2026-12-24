import type { DetectedContext, PlanConfig } from '@sedim/core'

/** The smallest complete module: one file, one import and one route, for Express. */
export function createHealthPlanConfig(ctx: DetectedContext, _selectedFeatures: string[]): PlanConfig {
  const src = ctx.structure.srcDir ?? 'src'
  const entrypoint = (c: DetectedContext) => c.codeArchitecture.appEntrypoint?.file ?? null

  return {
    moduleName: 'health',
    version: '0.1.0',
    templates: [
      {
        templateKey: 'health/health-check', // packages/health/src/health-check.ts
        outputPath: () => `${src}/sedim/health/health-check.ts`,
        overwriteStrategy: 'skip',
      },
    ],
    injections: [
      {
        type: 'import',
        target: entrypoint,
        variants: {
          express: {
            payload: `import { healthHandler } from './sedim/health/health-check'`,
            anchor: 'import',
            position: 'after',
          },
        },
      },
      {
        type: 'route',
        target: entrypoint,
        variants: {
          express: { payload: `app.get('/health', healthHandler)`, anchor: 'app.listen', position: 'before' },
        },
      },
    ],
    dependencies: [],
    devDependencies: [],
    envVars: [],
    schemaTables: [],
    peerContracts: [],
    // Any reason here stops the install before a file is written.
    ...(ctx.framework.value !== 'express' && { _unsupportedReasons: ['The health module only supports Express.'] }),
  }
}
