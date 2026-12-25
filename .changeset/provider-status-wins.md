---
'@grantgate/core': minor
'@grantgate/db': minor
'@grantgate/server': patch
'@grantgate/cli': patch
---

Keep the provider's word under the `provider_status` result mode: a workflow's `finish` report is noted on the
run and never ends it, running, not yet known to have started, timed out or given up on. A report that says
something else than how the provider ended the run is logged and put on the run once as `CALLBACK_MISMATCH`.
