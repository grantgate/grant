---

title: Grant
description: A self-hosted dashboard for managing releases and deploys on top of your existing CI.
---

Grant is a pre-alpha, self-hosted dashboard for managing releases and deploys on top of your existing CI.

## What works today

- Set up an instance, sign in, and create projects. Edit, validate, publish, and approve project configuration.
  Browse published and superseded revisions from the Configuration page. Opening a revision document
  requires configuration permission in the project and does not modify the draft. If your configuration
  permissions come only from a project role, use the HTTP API to edit or manage drafts and to export.
- Connect a GitHub App or Google Chat and test the connection. Background jobs check enabled, testable
  connections about every 15 minutes.
- Create CI tokens, announce releases from CI, and browse releases in the dashboard. Background jobs send
  cards to the Google Chat channels each project routes the event to, using the release's status at processing
  time. Only ready and failed statuses send cards, so intermediate states can be skipped. Only app channels
  support in-place edits; incoming webhooks reply in a thread or post a new message.
- Grant or revoke project roles over HTTP, including grants that expire after up to 30 days.
- Reject a run awaiting approval with `POST /api/v1/runs/{runId}/reject` and `{"comment": "…"}` (1 to 2000
  characters), as an eligible approver with a signed-in session and an `Origin` matching the Grant instance. One
  rejection closes the run and releases its lock. Protected environments and step-up guards require a recent
  sign-in.
- Submit an action request using `POST /api/v1/runs` with a signed-in session, an `Origin` matching the Grant
  instance, and a UUID `Idempotency-Key`. Grant checks the current release and configuration, permissions,
  action rules, and inputs. New requests that require approval also need enough eligible approvers. Run allowlists
  support roles and verified email addresses, not team membership.
  For new runs, Grant verifies the published revision document against its stored hash before admission.
  At the write it compares the stored hash to the verified value without hashing the document again.
  When step-up is required, freshness is checked before, not during, the write.
  If Grant finds an authorized replay before checking a new request, it returns the existing run without
  repeating these checks.
  New run requests for environments with freeze windows, freeze dates or business hours are rejected because
  those policies are not yet enforced at the write. When the API can identify a blocking freeze without
  evaluating action rules or visibility, it returns `423 run.freeze_active` with the reason and end time.

## What isn't wired in yet

Accepted requests are queued or await approval. Approval requests expire; queued runs do not dispatch to CI and
can hold their configured lock indefinitely. There is no cancellation API. Approving a run, run event and result
callbacks, run action buttons in the dashboard and chat, and a project role management page are not available.
Project configuration approval is already available; it is separate from approving a run.

See the [README](https://github.com/grantgate/grant#readme) to run Grant from source.
