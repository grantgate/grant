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

## Development

Requires Node 24 or newer and pnpm 12 (`npm install -g pnpm@12.26.0`, or `corepack enable` on Node 24).

```bash
pnpm install
cp .env.example .env.local   # then set GRANT_MASTER_KEY
pnpm dev                     # server on :8080, dashboard on Vite's port with /api proxied
pnpm check                   # lint, SPDX headers, types, package boundaries, tests
```

Open the dashboard at http://localhost:5173 (`GRANT_BASE_URL`); it proxies `/api` to the server. Sign-in needs at
least one provider: set the `GRANT_AUTH_*` variables in `.env.local` (see `.env.example`) and register
`http://localhost:5173/api/auth/callback/<id>` with it. On its first start the server prints a one-time setup link
(`/setup#token=grant_setup_…`) on standard output; open it, sign in, add a passkey and name your organization to
become the instance admin.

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

- Contributions: see [CONTRIBUTING.md](CONTRIBUTING.md). Every commit needs a DCO sign-off.
- Vulnerabilities: see [SECURITY.md](SECURITY.md). Do not open public issues for them.
- License: [Apache-2.0](LICENSE).
