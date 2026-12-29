# Contributing to Grant

Thanks for helping. Code, docs, translations, templates, connectors, design and triage are all welcome.

## Dev setup

```bash
npm install -g pnpm@12.26.0   # or `corepack enable` on Node 24, which reads packageManager
pnpm install
cp .env.example .env.local
pnpm dev
```

Node 24 or newer is required.

## Before you open a pull request

```bash
pnpm check
```

This runs Biome, the SPDX header check, the banned-names check, TypeScript, the build, the package
boundary rules (dependency-cruiser) and the unit tests.

CI also checks every page of the dashboard for accessibility faults (axe), which `pnpm check` leaves out
because it needs a browser. If you change a page, run it too:

```bash
pnpm a11y
```

It uses the Chrome of your machine. Without one, run
`pnpm --filter @grantgate/web exec playwright-core install chromium` once. A new route needs a scene in
`apps/web/a11y/`; `pnpm a11y -- --only=rules` runs the scenes with that in their name.

## Rules that CI enforces

- **Formatting and lint:** Biome. Run `pnpm format` to fix most issues.
- **SPDX header:** every source file starts with `// SPDX-License-Identifier: Apache-2.0`.
- **Package boundaries:** `config-model`, `expression` and `card-model` stay free of Node APIs, `core`
  talks to the database and connectors only through ports, and connectors use `ctx.http`, never the
  global `fetch`.
- **Exact versions:** dependencies are pinned exactly, and pnpm refuses versions younger than 7 days.
- **Banned names:** `pnpm terms` refuses the names listed in `scripts/check-terms.mjs`, in code, comments,
  tests, fixtures, docs and file names. Use generic examples such as `acme`.

## Commits and pull requests

- **Work on a branch** and open a pull request. `main` is protected and only takes squash merges.
- **PR title:** Conventional Commits, for example `feat(builder): add rule tester`. The squash commit
  on `main` uses the PR title as its whole message, so keep it to one line that says what changed.
- **DCO (contributors outside the `grantgate` organisation):** sign off every commit with
  `git commit -s` to certify the [Developer Certificate of Origin](https://developercertificate.org/).
  Forgot? `git rebase --signoff main`. Members of the organisation are exempt, as configured in
  `.github/dco.yml`; their contributions are covered by section 5 of the Apache License.
- **Changesets:** run `pnpm changeset` when a published package or the server's behaviour changes.
  Pick `patch` for fixes, `minor` for features, and `major` only for breaking changes after 1.0.

## Security-sensitive areas

Review the final diff locally and address blocking findings before merging. Run `pnpm check` on the
reviewed version. For security-sensitive changes, check the invariants in [AGENTS.md](AGENTS.md).

## Getting help

Ask on the issue or pull request you are working on.
