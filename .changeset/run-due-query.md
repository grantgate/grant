---
'@grantgate/db': patch
---

Add `listDueRuns`, the runs the reconciler looks at: uncertain dispatches and running runs that are due or past their time limit, and queued runs that lost their `run.dispatch` job. Nothing reads it yet.
