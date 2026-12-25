---
title: Module authoring
description: How to build a module that the Sedim CLI can install.
slug: module-authoring
---

A module is a folder of source files plus one function that decides which of them a project gets. The CLI does the rest: it detects the stack, asks for features, writes the files, edits the entry file and fills in `.env`.

Start from [`examples/health`](https://github.com/Sedimie/Sedim/tree/main/examples/health). It is the smallest complete module, and a test installs it on every change.

## Files

| File | Purpose |
| --- | --- |
| `registry/<module>/latest.json` | Manifest: name, features, supported stacks |
| `packages/<module>/src/plan-config.ts` | Exports `create<Module>PlanConfig` |
| `packages/<module>/planConfig/plan-config.js` | The same file, compiled. This is what the installed CLI downloads, so build and commit it with every change |
| `packages/<module>/src/**` | The files users get |

The types are in [`packages/core/src/types.ts`](https://github.com/Sedimie/Sedim/blob/main/packages/core/src/types.ts). They are the contract, so check there when this page and the code disagree.

**A merge to `main` is a release.** The CLI reads manifests, plans and source files from `main`, so users get a change right away, including people with an older CLI.

## Manifest

- `name`: the word people type after `sedim add`.
- `features`: groups of options, such as `{ "providers": ["email-password", "totp"] }`.
- `featureMeta`: the question and labels the CLI shows for each group. Without it, the CLI makes them from the names.
- `requires.envVars` and `envVarMeta`: variables the module can need. `requiredFor` limits one to certain features.
- `adapters`: supported frameworks and ORMs.

## The plan function

```ts
export function createHealthPlanConfig(ctx: DetectedContext, selectedFeatures: string[]): PlanConfig
```

`ctx` describes the project. The parts you need most are `ctx.framework.value`, `ctx.orm.value`, `ctx.db.value`, `ctx.structure.srcDir` and `ctx.codeArchitecture.appEntrypoint`. Each detected value also has a `confidence` and the `evidence` for it.

The function must not read or write files. It only returns a `PlanConfig`:

| Field | Meaning |
| --- | --- |
| `moduleName` | Same as the manifest |
| `version` | Three numbers, starting with `0.` and at least `0.1.0`. The CLI refuses anything else |
| `templates` | Files to write |
| `injections` | Edits to files the project already has |
| `dependencies`, `devDependencies` | Packages to install. You can pin one: `argon2@0.44` |
| `envVars` | Variables to add to `.env`. Existing ones are kept |
| `schemaTables` | Tables the module needs, for conflict checks |
| `peerContracts` | Other modules this one needs |
| `_unsupportedReasons` | Optional. Any text here stops the install and is shown to the user |

### Templates

```ts
{
  templateKey: 'health/health-check',
  outputPath: () => `${src}/sedim/health/health-check.ts`,
  overwriteStrategy: 'skip',
}
```

`templateKey` is the module name plus the path inside `packages/<module>/src`, without the extension. `.ts`, `.tsx`, `.css` and `.prisma` are tried in that order, then the `templates` folder.

`overwriteStrategy` applies when the file exists:

- `skip`: keep the file once the user has changed it, also with `--force`. Use it for all logic.
- `ask`: ask first. Use it for pages and config.
- `overwrite`: replace it. Rarely right, because the file belongs to the user.

`links` marks the one file that connects your module to others, with the names of the installed modules it uses. They work as `// #if` blocks in it. `sedim add` of any other module writes this file again, so people can add modules in any order. Look on the disk for the other module, and import from it nowhere else.

### Placeholders

The CLI fills these in inside templates: `{{API_BASE_PATH}}`, `{{COOKIE_NAME}}` and `{{FRAMEWORK}}`. The full list is in `packages/cli/src/thinker/resolve-template.ts`. A new placeholder only works for people who have updated their CLI.

Write relative imports with `.js`. The CLI removes the extension so every bundler can resolve them.

### Code for one feature

Mark code that only some features need. The CLI removes the blocks of features the user did not pick, and the imports nothing uses after that:

```ts
// #if totp
export async function enableTotp() {}
// #endif
```

`// #if magic-link | oauth-*` keeps the block when any of them is picked.

CLI 1.0.3 and older leave the whole file in. So leave a file out of the plan only when `ctx.supports?.includes('feature-blocks')` is true. Otherwise the remaining imports would not resolve.

### Injections

```ts
{
  type: 'route',
  target: c => c.codeArchitecture.appEntrypoint?.file ?? null,
  variants: {
    express: { payload: `app.get('/health', healthHandler)`, anchor: 'app.listen', position: 'before' },
  },
}
```

`target` returns the file to edit, or `null` for none. Keep it to one import and one route. Next.js usually needs no edits, because new files are enough.

## Rules

1. Installed code never imports `@sedim/*`. It must work after the CLI is gone.
2. Everything lands in `src/sedim/<module>/`, apart from files a framework expects elsewhere, such as Next.js pages.
3. No `any`, and the result compiles in strict mode.

## Test it

Copy `packages/cli/tests/thinker/example-module.test.ts`. It installs the example into a playground project and checks the result. To check that a real install compiles, see `packages/cli/tests/stamping/stamp-check.mts`.
