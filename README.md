<h1>
    <picture>
        <source media="(prefers-color-scheme: dark)" srcset="apps/docs/src/assets/wordmark-dark.svg">
        <img src="apps/docs/src/assets/wordmark-light.svg" alt="Grant" width="264" height="48">
    </picture>
</h1>

A self-hosted dashboard for managing releases and deploys on top of your existing CI.

> **Status: pre-alpha.** Grant is not ready for production use.

Today, Grant tracks releases and posts Google Chat cards of releases and of runs, and runs an action on your CI
once the configured checks pass. The ready card of a release has a button for each action that can be run for
it, in the channels a Google Chat app posts to. The goal is to also let teams design actions in the dashboard
and approve runs from chat. Those features are still in development.

## What works today

Grant is not feature-complete. On `main` you can:

- Set up an instance from the browser with a one-time setup link, and sign in with GitHub, Google, a generic
  OIDC provider or a passkey.
- Create projects; write, check, publish and approve their configuration; export a project or a template.
  The Configuration page lists published and superseded revisions. Opening a revision document requires
  configuration permission in that project and does not change the draft. Use `GET /api/v1/projects/{project}/config/revisions` for the list and
  `GET /api/v1/projects/{project}/config/revisions/{revisionId}` for one document, and
  `GET /api/v1/projects/{project}/config/diff` for what publishing the draft would change.
  A builder or project admin of a project edits, publishes and exports its configuration in the dashboard,
  whatever their role in the organization.
  Importing an export as a new project requires organization-level configuration permission.
- Create a project's CI tokens, announce releases with `grant release announce`, and browse releases.
  Background jobs send cards to the Google Chat channels each project routes the event to, using the release's
  status at processing time. Only ready and failed statuses send cards, so intermediate states can be skipped.
  Only app channels support in-place edits; incoming webhooks reply in a thread or post a new message.
- See runs in chat: a run that waits for approval has a card of its own, and a run that is sent shows its start
  and end on its release's card.
- Run an action of a release on GitHub Actions, as an HTTP request or as a manual checklist: from the
  release's page in the dashboard, which also lists the release's runs, from its button on the release's card
  in Google Chat, confirmed in Grant, or with `POST /api/v1/runs` by a signed-in person (a CI token cannot start
  a run yet). A webhook channel's card has no buttons, as a press cannot come back from it.
- Check the structure and internal references of a project JSON file locally with
  `grant project validate ./project.json`. It does not check card blocks, expressions, templates, database
  storage, connections, the settings each action's connector needs, organization policy, what this version
  cannot run (`CFG-506`), or whether a `select` or `multiselect` has options (`CFG-102`). For those checks, use
  server-side validation on the project draft or export envelope.
- Give members of the organization project roles (`project_admin`, `builder`, `deployer`, `approver`,
  `viewer`), for good or for up to 30 days, over HTTP; a member who creates a project becomes its project admin.
- Keep an organization's connections (a GitHub App, Google Chat, an HTTP endpoint) with write-only,
  envelope-encrypted secrets.
  Test them on demand, or let background jobs check enabled, testable connections about every 15 minutes.

### Run admission

`POST /api/v1/runs` requires a signed-in session, an `Origin` matching the Grant instance, and a UUID
`Idempotency-Key`. Reuse the same key and body when retrying the same request. Grant checks the current release
and published configuration, permissions, action rules and inputs. Run allowlists support roles and verified
email addresses, not team membership.

Freeze windows, freeze dates and business hours are enforced when a run is requested, by the database's clock.
Recurring freezes and business hours use their own time zone, else the project's, else UTC when the project
sets none; freeze dates carry their own offset.

- A freeze returns `423 run.freeze_active` with its reason and end time, whatever `freezeBehavior` or
  `guards.freeze` say, because break-glass is not available yet.
- Outside business hours, `block` and `break_glass` return `423 run.freeze_active` with neither, and
  `require_approval` admits the run with at least one approval required.
- A calendar that cannot be evaluated returns `409 run.policy_unavailable`.

Availability, `visibleWhen`, rules and the run allowlist are checked before a freeze or closed hours are
reported, and `visibleWhen`, rules and input conditions can read `environment.frozen`,
`environment.freezeReason` and `environment.withinBusinessHours`. Approvals, confirmation and step-up are asked
for only when the calendar allows the run. If the calendar answer stops holding before the run is saved, Grant
checks the request again, and after three attempts returns `503 run.outside_window` without creating a run.

For new runs, Grant reads the published revision within the run's organization and project and computes its
hash to verify the stored document before admission. At the write, it compares the stored hash to the value
already verified. This write-time comparison cannot detect changes made after verification if the stored hash
stays the same.
A new run is saved only while the session that was checked is still live and working in the organization and,
for protected environments and actions or environments configured to require step-up, still fresh. A session
that ends or changes organization during the request gets `409 auth.session_changed` and no run. If something
the save needs stays busy, Grant tries three times and then returns `503 run.access_unavailable` without
creating a run; send the same request with the same idempotency key again. If the database's clock is behind
the server's and has not reached the start of a new sign-in, starting, approving, rejecting or cancelling a run
returns `503 auth.clock_skew`: try again in a few seconds, and synchronise the two clocks. If Grant finds an
authorized replay before checking a new request, it returns the existing run without repeating these checks.

For `409 run.stale_revision`, reload both the release and published configuration. Use the current release
revision in `releaseRevision` and the current published revision ID in `rev`, with a new idempotency key
if the request body changed. If the values are unchanged and the error persists, ask an administrator to
check the revision. For `409 run.invalid_config`, follow the response detail to repair or inspect the revision. For `503 run.snapshot_unavailable`, retry with the same idempotency key and request body.

For number inputs, the minimum is the step base (zero if omitted). CEL treats the input as a `double`
if either the base or the step is fractional. Use double literals in arithmetic with these inputs,
for example `inputs.amount / 2.0`.

An accepted request is queued or awaits approval. New requests that require approval are refused if there are
not enough eligible approvers at the time of the check. An authorized replay returns the current run status
without rechecking quorum. Approval requests expire. A queued run is sent about 5 seconds after it is asked
for, or at once in a protected environment; one that waited for approval is due as soon as it has the last
one. Before sending a run Grant judges it again, and one it refuses then ends `dispatch_failed`; so does one
that has been due for more than 60 minutes, with `dispatch_expired`, without being sent. A run holds its
configured lock, blocking other requests for the same lock, until it ends. A page for a single run in the
dashboard, approving from chat, break-glass, a project role management page, and the Action Builder are not
available yet. Configuration approval is separate and already works.

An eligible approver can approve a waiting run with `POST /api/v1/runs/{runId}/approve`, with an optional
`{"comment": "…"}`, or reject it with `POST /api/v1/runs/{runId}/reject`, with a required one (1 to 2000
characters), using a signed-in session and a matching `Origin`. The approval that reaches the quorum queues the
run. It is refused if the action is not available for the release's current status, if the action's rerun policy
no longer allows the run, during a freeze, and outside business hours unless their policy is `require_approval`;
approvals short of the quorum and rejections are still recorded. One rejection closes the run and releases its
lock. Protected environments and step-up guards require a passkey confirmation.

`POST /api/v1/runs/{runId}/cancel` cancels a run that has not been sent to your provider: one that awaits
approval, is blocked, or is queued and not yet claimed for dispatch. It releases the run's lock. The person who
asked for the run can cancel it, as can project admins and organization owners and admins; a deployer cancels
only their own runs. It takes a signed-in session and a matching `Origin`, and an optional `{"comment": "…"}`.
It works even when the release or the configuration has changed or the environment is frozen, and needs no
passkey confirmation. A run past its approval deadline that has not expired yet ends as cancelled. Sending it again
returns the cancelled run. A run that was sent returns `409 run.invalid_transition`: stop it in your CI or
provider.

So does a run that Grant may have sent but cannot tell whether it started. To cancel such a run, first check
your CI or provider, then add `"confirmMayStillBeRunning": true` to the body. Grant accepts that 60 seconds or
more after it began sending the run, and until then answers 409 with the time to try again. The cancellation
releases the run's lock, though the run may still be working: stop it in your provider if it must not go ahead.
A report its workflow sends afterwards is noted on the run, which stays cancelled.

## Run it

`ghcr.io/grantgate/grant:edge` is the image of `main`, for amd64 and arm64: it moves to a commit once that
commit has passed CI, unless a newer one was merged meanwhile. It is not a release: Grant is pre-alpha, and
there are no version tags and no `latest` yet. With `GRANT_BASE_URL`, `GRANT_MASTER_KEY` and a login provider
in `deploy/docker/.env`:

```bash
cd deploy/docker
docker compose --profile sqlite up -d
docker compose --profile sqlite logs   # holds the one-time setup link
```

[Run the container image](apps/docs/src/content/docs/container-image.md) says how to check where an image came
from (`gh attestation verify`), how to pin a digest, and how to build one from a checkout.

## Development

Requires Node 24 or newer and pnpm 12 (`npm install -g pnpm@12.26.0`, or `corepack enable` on Node 24).

```bash
pnpm install
cp .env.example .env.local   # then set GRANT_MASTER_KEY
pnpm dev                     # server on :8080, dashboard on Vite's port with /api and /hooks proxied
pnpm check                   # lint, SPDX headers, banned names, types, build, package boundaries, tests
```

Open the dashboard at <http://localhost:5173> (`GRANT_BASE_URL`); it proxies `/api` and `/hooks` to the server. Sign-in needs at
least one provider: set the `GRANT_AUTH_*` variables in `.env.local` (see `.env.example`) and register
`http://localhost:5173/api/auth/callback/<id>` with it. On its first start the server prints a one-time setup link
(`/setup#token=grant_setup_…`) on standard output; open it, sign in, add a passkey and name your organization to
become the instance admin.

One process serves the API and the dashboard and runs background jobs, such as connection health checks. With
Postgres you can run several replicas and split them with `GRANT_ROLE=web` and `GRANT_ROLE=worker`.
Replicas that share a Postgres database can start together, also for an upgrade: one applies the startup
migrations under a Postgres advisory lock while the others wait, and say so in their log once they have waited
10 seconds. Versions from before this do not take that lock. With one of those, start one replica and wait for
it to finish starting before starting more.

The first upgrade to a version that sends runs needs more care. A new `all` replica sends runs at once, and an old
one answers a workflow’s report with 401, so that report is lost. Stop the old `all` replicas before the first
new one starts, or split into `web` and `worker` first and upgrade `web` first.

A server of a version before the limits on who may use a connection ignores them, so do not run one beside or
roll back to one after setting a limit.

## Repository layout

```text
apps/        server (Hono, Node), web (React + Vite), docs (Starlight), worker (Workers edition, not built yet)
packages/    config-model, expression, card-model, core, db, auth, ui, connector-*, sdk, cli
actions/     grant-action for GitHub Actions, not built yet
deploy/      docker (image + compose); no Helm chart yet
templates/   built-in project templates
examples/    anonymized example projects
```

## Contributing, security and license

- Contributions: see [CONTRIBUTING.md](CONTRIBUTING.md). Contributors outside the `grantgate` organisation sign
  off every commit (DCO).
- Vulnerabilities: see [SECURITY.md](SECURITY.md). Do not open public issues for them.
- License: [Apache-2.0](LICENSE).
