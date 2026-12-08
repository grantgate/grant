---
'@grantgate/connector-sdk': minor
'@grantgate/connector-github': minor
'@grantgate/config-model': minor
'@grantgate/sdk': minor
'@grantgate/cli': minor
---

Dispatch GitHub Actions workflows and take their results back. The connector SDK gains the executor and inbound contracts, `ConnectorError` with `sentToProvider`, Web Crypto helpers (PEM normalizer, RS256 JWT, HMAC) and a test harness with a fake GitHub. The GitHub connector dispatches `workflow_dispatch` with `return_run_details`, correlates by the `grant:<run id>` marker, maps run statuses, cancels, verifies webhooks and generates the workflow snippet. `grant run finish` and `grant run event` report from the workflow with `GRANT_CONTEXT`, and config-model exports `TERMINAL_RUN_STATUSES` and `RUN_EVENT_TYPES`.
