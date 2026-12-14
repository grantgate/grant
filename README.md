# Grant

Design your own release buttons. Approve from chat. Self-hosted and free.

> **Status: pre-alpha.** Nothing here is ready to run in production yet. Follow the roadmap in
> GitHub Discussions.

Grant is a gate, a trigger and a ledger that sits on top of the CI you already have:

- **Gate before dispatch.** Nothing reaches production until someone allowed to approves or presses
  the button, on any GitHub or GitLab plan.
- **Build your own actions.** Each project designs its own buttons, forms, rules and chat cards in the
  web UI, with templates, live preview and dry-run.
- **Approve from chat.** Google Chat first, then Slack, Teams and Discord, with the card updated in
  place.

## What works today

Grant is not feature-complete. On `main` you can:

- Set up an instance from the browser with a one-time setup link, and sign in with GitHub, Google, a generic
  OIDC provider or a passkey.
- Create projects and write, check, publish and approve their configuration from the dashboard or over HTTP;
  export a project or a template, and import an export as a new project.
- Create a project's CI tokens and announce releases from CI with `grant release announce`, then browse each
  project's releases, and post each release's card to the chat channels the project routes it to, kept up to
  date as the release changes.
- Give members of the organization project roles (`project_admin`, `builder`, `deployer`, `approver`,
  `viewer`), for good or for up to 30 days, over HTTP; a member who creates a project becomes its project admin.
- Keep an organization's connections (a GitHub App, Google Chat) with write-only, envelope-encrypted secrets:
  set them up from the forms their connectors declare, test them, and have each one checked again every 15
  minutes.

### Run admission

Start a run request over HTTP with a signed-in session (`POST /api/v1/runs`). Grant checks permission, action
availability, project rules and inputs, then queues the request or records it as awaiting approval. Neither
queued nor approval-gated requests dispatch from a running server yet: the dispatch worker and approval API
are not wired in. Starting actions from the dashboard or chat, card buttons, a page for project roles and the
Action Builder are also not built yet.

## Development

Requires Node 24 or newer and pnpm 12 (`npm install -g pnpm@12.26.0`, or `corepack enable` on Node 24).

```bash
pnpm install
cp .env.example .env.local   # then set GRANT_MASTER_KEY
pnpm dev                     # server on :8080, dashboard on Vite's port with /api proxied
pnpm check                   # lint, SPDX headers, banned names, types, build, package boundaries, tests
```

Open the dashboard at <http://localhost:5173> (`GRANT_BASE_URL`); it proxies `/api` to the server. Sign-in needs at
least one provider: set the `GRANT_AUTH_*` variables in `.env.local` (see `.env.example`) and register
`http://localhost:5173/api/auth/callback/<id>` with it. On its first start the server prints a one-time setup link
(`/setup#token=grant_setup_…`) on standard output; open it, sign in, add a passkey and name your organization to
become the instance admin.

One process serves the API and the dashboard and runs background jobs, such as connection health checks. With
Postgres you can run several replicas and split them with `GRANT_ROLE=web` and `GRANT_ROLE=worker`.

## Repository layout

```text
apps/        server (Hono, Node), web (React + Vite), worker (Workers edition), docs (Starlight)
packages/    config-model, expression, card-model, core, db, auth, ui, connector-*, sdk, cli
actions/     grant-action for GitHub Actions
deploy/      docker (image + compose), helm
templates/   built-in project templates
examples/    anonymized example projects
```

## Contributing, security and license

- Contributions: see [CONTRIBUTING.md](CONTRIBUTING.md). Contributors outside the `grantgate` organisation sign
  off every commit (DCO).
- Vulnerabilities: see [SECURITY.md](SECURITY.md). Do not open public issues for them.
- License: [Apache-2.0](LICENSE).
