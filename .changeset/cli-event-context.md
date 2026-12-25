---
'@grantgate/cli': minor
'@grantgate/connector-github': patch
---

In GitHub Actions, `grant run finish` and `grant run event` read the run context from the workflow's
`grant_context` input when `GRANT_CONTEXT` is not set, and mask the run token in the log. The GitHub workflow
snippet no longer puts the context in a step's env, which GitHub prints with the run token in it.
