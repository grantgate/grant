# AGENTS.md

Instructions for AI coding agents working in this repository. Humans should start with
[README.md](README.md) and [CONTRIBUTING.md](CONTRIBUTING.md); everything here applies to them too.

## Project

Grant is an open-source, self-hosted dashboard that gates, triggers and records releases and deploys on
top of the CI a team already has. Each project designs its own environments, release types, actions
(buttons), rules and chat cards in the web UI. Status: pre-alpha.

## Setup

- Node 24 or newer, pnpm 12 (`npm install -g pnpm@12.26.0`, or `corepack enable` on Node 24).
- `pnpm install`
- `cp .env.example .env.local`, then set `GRANT_MASTER_KEY` (base64 of 32 random bytes).

## Commands

| Task                                                    | Command                                          |
| ------------------------------------------------------- | ------------------------------------------------ |
| Server (:8080) and dashboard (proxies `/api`, `/hooks`) | `pnpm dev`                                       |
| All CI checks but `pnpm a11y`; run before you finish    | `pnpm check`                                     |
| Format and auto-fix lint                                | `pnpm format`                                    |
| Build all packages and apps                             | `pnpm build`                                     |
| Type-check                                              | `pnpm typecheck`                                 |
| Unit tests                                              | `pnpm test`                                      |
| One package                                             | `pnpm turbo run test --filter=@grantgate/<name>` |
| Package boundaries (needs `pnpm build` first)           | `pnpm depcruise`                                 |
| Banned names                                            | `pnpm terms`                                     |
| Accessibility of every page; in CI, needs a browser     | `pnpm a11y`                                      |
| Add a changeset                                         | `pnpm changeset`                                 |

A task is not done until `pnpm check` exits 0.

## Layout

```text
apps/server     Hono on Node: REST API, jobs, serves the built dashboard (composition root)
apps/web        React 19 + Vite SPA (TanStack Router/Query, Tailwind v4)
apps/worker     Cloudflare Workers edition (Phase 6), type-checked only for now
apps/docs       Starlight documentation site (EN, TH)
packages/       @grantgate/* libraries: config-model, expression, card-model, words, core, db,
                auth, ui, connector-sdk, connector-<name>, sdk, cli
actions/        grant-action for GitHub Actions, not built yet
deploy/         Dockerfile, compose.yaml; no Helm chart yet
templates/      built-in project templates · examples/ anonymized example projects
```

## Architecture rules

These are enforced by dependency-cruiser and Biome. Do not work around them.

- `config-model`, `expression`, `card-model` and `words` are pure: no `node:*`, no database, no network. They run
  in the browser, Node and Workers.
- `core` reaches the database, auth and connectors only through port interfaces in
  `packages/core/src/ports.ts`. Adapters are wired together in `apps/*`.
- A connector imports only `connector-sdk` and `card-model`, and makes HTTP calls through `ctx.http`
  (SafeFetch), never the global `fetch`.
- `ui` never imports `core`, `db`, `auth` or connectors.
- User-written logic is CEL (via `packages/expression`) and `{{ path }}` templates only. Never evaluate
  JavaScript from config, templates or user input.
- Configuration lives in the web UI and the versioned project config document. Never hardcode a
  project, action, workflow, rule or card into the code.

## Code style

- TypeScript strict, ESM only. Relative imports keep the `.ts` extension (`./app.ts`); tsc rewrites them
  to `.js` on build, and Node runs `src` directly in dev.
- Biome formats: 4 spaces, single quotes, no semicolons, line width 110.
- Every source file starts with `// SPDX-License-Identifier: Apache-2.0` (`/* … */` in CSS).
- Use the canonical names (run statuses, roles, permissions, executor kinds, env vars) exported from
  `@grantgate/config-model` and `@grantgate/auth`. Do not invent new spellings.
- Errors shown to users say what is wrong and how to fix it. Never fail silently.
- A sentence the server says to a person is written inside `said()` of `@grantgate/words`, with an id from
  its registry and the values it names, so that a page can say it in another language. Its Thai goes in
  `apps/web/locales/th/words.json`.

## Testing

- Put tests next to the code as `*.test.ts` (Vitest). Pure packages run in `happy-dom`.
- No test calls a real provider. Use the fake servers in `connector-sdk` testing helpers.
- Time and IDs come from the `Clock` and `IdGenerator` ports so tests stay deterministic.
- Add or update tests for every behaviour change, including the unhappy paths.

## Dependencies

- Versions are pinned exactly, and pnpm refuses any release younger than 7 days
  (`minimumReleaseAge`). Do not loosen either setting.
- Prefer existing dependencies. A new runtime dependency needs a reason in the PR, a license compatible
  with Apache-2.0 (no GPL or AGPL), and must not request install-time permissions without review
  (`pnpm approve`).

## Banned names

Grant grew out of an internal tool but is a general-purpose project now. The names of that tool and of
the organisation behind it must not appear anywhere in this repository: code, comments, tests,
fixtures, docs or file names. The list lives only in `scripts/check-terms.mjs`, and `pnpm terms`
enforces it. Use generic examples such as `acme`.

## Security-sensitive areas

Before merging, review the final diff locally, address blocking findings, and run `pnpm check`.
For security-sensitive changes, also verify these invariants:

- Never log, return or render secret values. Secrets are referenced by name and resolved at run time.
- Verify every inbound request (signature, token, timestamp) before reading its body.
- GitHub Actions are pinned by commit SHA, with the version in a trailing comment.

## Commits and pull requests

- Work on a branch, never on `main`. Pull requests are squash-merged with the PR title as the message.
- Commit messages and PR titles are a single Conventional Commits line, such as
  `feat(builder): add rule tester`. No body and no trailers (`Co-Authored-By`, `Signed-off-by`).
- DCO sign-off is required only from contributors outside the `grantgate` organisation
  (`.github/dco.yml`). Agents working for maintainers do not add it.
- Add a changeset when a published package or the server's behaviour changes.
- Do not commit `.env*` files, databases or build output.

## Planning documents

Design decisions live in an internal `.plan/` directory that is not part of the public repository. If
it exists in your checkout, `.plan/01-grant-master-plan.md` §19 is the decision register, and each of the
numbered documents owns one topic (03 config model, 07 expressions, 09 architecture, 10 data model,
11 connectors, 12 auth, 13 security). Follow them, and update them when a decision changes.
