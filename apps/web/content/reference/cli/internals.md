---
title: CLI internals
description: How the detector, thinker and writer work together.
slug: cli/internals
---

## Overview

`sedim add` runs in three stages: detect the stack, make a plan, write it. Nothing in your project changes before the plan is complete and you have agreed to it.

---

## C4 Architecture Diagrams

### Level 1: System Context Diagram

```
+-------------------------------------------------------------------+
|                            Developer                              |
+-------------------------------------------------------------------+
                                  |
                                  | runs `sedim add <module>`
                                  v
+--------------------+                       +----------------------+
|                    |  fetches manifests    |                      |
|     Sedim CLI      | --------------------> |    Sedim Registry    |
| (Local Executable) |                       | (GitHub Raw / Local) |
|                    |                       +----------------------+
+--------------------+
          |
          | inspects AST & writes code
          v
+--------------------+
|                    |
|   Target Project   |
| (Next/Express/...) |
+--------------------+
```

### Level 2: Container Diagram (Three Stages)

```
Target Repository Files
          |
          v
+--------------------+
|    1. Detector     |  AST Scan (ts-morph) & Dependency Analysis
|                    |  --> Output: DetectedContext
+--------------------+
          |
          v
+--------------------+
|    2. Thinker      |  Manifest Loading, Feature Selection, PlanConfig
|                    |  --> Output: InstallPlan & SessionState
+--------------------+
          |
          v
+--------------------+
|    3. Writer       |  File Writing, AST Injections, .env Updates
|                    |  --> Stamped Module in src/sedim/
+--------------------+
```

---

## 1. Detector (`packages/cli/src/detector/`)

The Detector inspects the target project and produces a `DetectedContext`. Every value has a confidence, so the CLI knows when to ask.

### Detection Strategies

| Aspect | Implementation | Signals Used |
|---|---|---|
| **Framework** | `detect-framework.ts` | Config files (`next.config.*`), dependencies (`next`, `express`, `hono`, `fastify`), AST calls (`express()`, `new Hono()`, `fastify()`). |
| **ORM** | `detect-orm.ts` | `schema.prisma`, `drizzle.config.*`, dependency trees. |
| **Database** | `detect-db.ts` | Connection string hints, driver packages (`pg`, `mysql2`, `better-sqlite3`, `@libsql/client`). |
| **Architecture** | `detect-code-architecture.ts` | Locates entrypoint (`src/app.ts`, `src/index.ts`, `src/server.ts`), variable names, and AST injection anchors. |
| **Frontend** | `detect-frontend.ts` | Subdirectory & workspace scans (`client/`, `frontend/`, `apps/web/`) detecting React + Vite or Vue + Vite. |
| **Conflicts** | `detect-auth-signals.ts` | Scans for existing auth libraries (`next-auth`, `@auth/core`, `lucia`, `passport`) to prevent collisions. |

### AST Anchor Resolution

The detector uses `ts-morph` to identify insertion points without breaking formatting:
- **Import Anchors**: Identifies the last existing `ImportDeclaration` to place imports at the top of the file cleanly.
- **Route Anchors**: Identifies server listen statements (`app.listen`) or default exports (`export default app`) to mount routes immediately beforehand.

---

## 2. Thinker (`packages/cli/src/thinker/`)

The Thinker turns the `DetectedContext` and the selected features into an `InstallPlan`: the files, edits, packages and variables, with every conflict already found. The type is in `packages/core/src/types.ts`.

### Key Stages

1. **Manifest Loading** (`load-module-manifest.ts`): Reads `registry/<module>/latest.json`. The npm package carries the modules, so one CLI version always installs the same code. (CLI 1.0.3 and older download them from GitHub `main`.)
2. **Feature Resolution**: In interactive mode, presents feature multiselect prompts grouped by manifest categories.
3. **PlanConfig Execution** (`load-plan-config.ts`): Invokes `create<Module>PlanConfig(ctx, features)`.
4. **Template Resolution** (`resolve-template.ts`): Loads template files and performs variable substitution (`{{API_BASE_PATH}}`, `{{FRAMEWORK}}`, `{{COOKIE_NAME}}`).
5. **Conflict Classification** (`classify-conflicts.ts`): Cross-references planned files against the filesystem, flagging collisions as `pending-user-choice`, `skip`, or `overwrite`.
6. **Session Snapshot** (`session/`): Persists `.sedim/session.json` so interrupted operations can resume with `sedim continue`.

---

## 3. Writer (`packages/cli/src/writer/`)

The Writer applies the plan in this order, so new files exist before anything imports them:

```
Dependencies  -->  File Creation  -->  Import Injections  -->  Code Injections  -->  Env Vars
```

1. **Dependencies** (`package-manager.ts`): Runs package manager install (`pnpm`, `npm`, `yarn`, `bun`).
2. **File Creation** (`write-file.ts`): Writes files respecting `overwriteStrategy`. `.sedim/stamped.json` holds a hash of every file Sedim wrote. When you run `add` again, a `skip` file you never changed gets the new version. A file you changed is always kept, also with `--force`, and the new version goes to `.sedim/new/` so you can compare them. (From CLI 1.1. Older versions keep every existing `skip` file.)
3. **Import Injections** (`inject-imports.ts`): Prepends or inserts import statements after the last detected import.
4. **Code Injections** (`inject-code.ts`): Injects routing code, middleware registration, or layout wrappers at the exact AST anchor.
5. **Environment Variables** (`update-env.ts`): Appends required variables to `.env` with descriptions and default examples without overwriting existing secrets.

---

## Error Handling & Recovery

- A template that cannot be loaded stops the install before anything is written.
- After a failure, the session is kept. Run `sedim continue` to finish.
- Rolling back: Every plan generates `rollbackHints` indicating which files were created and which were modified.
