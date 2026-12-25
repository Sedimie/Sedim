---
title: CLI commands
description: Complete reference for all sedim CLI commands.
slug: cli/commands
---

## sedim init

Detect your stack and initialize sedim in this project.

```bash
sedim init
sedim init --force   # reinitialize even if already set up
```

## sedim add

Install a module into your project.

```bash
sedim add auth
sedim add auth --dry-run   # preview without writing
sedim add auth --force     # skip conflict checks
```

## sedim plan

Compute and preview the install plan without writing files.

```bash
sedim plan auth
```

## sedim diff

Show per-file diffs of what a module install would change.

```bash
sedim diff auth
```

## sedim upgrade

Bring installed modules to the version of this CLI. Your edits stay: changes are merged the way git does it, and files that cannot be merged are listed. Files you deleted stay deleted.

```bash
sedim upgrade            # everything
sedim upgrade auth
sedim upgrade --check    # changes nothing, exits with 1 if something is outdated
```

Coming from 1.0:

- Those versions kept no record, so run `sedim add <module> --with <its features>` once instead.
- People can now turn on two-factor before they confirm their email. If you want the old rule, set `confirmEmailBefore2fa: true` in `auth/rules.ts`.
- The `refresh_tokens` table is gone. It was never filled. Compare `POST /refresh` in the auth reference if you use `jwt`.

## sedim check

Start your app and test every installed feature through it, in about 15 seconds. Sedim needs a way to sign people up, so it comes with `email-password`.

```bash
sedim check
```

## sedim continue

Resume an interrupted module install.

```bash
sedim continue auth
```

## sedim doctor

Validate your setup and diagnose common issues.

```bash
sedim doctor
```
