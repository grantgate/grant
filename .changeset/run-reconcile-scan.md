---
'@grantgate/server': patch
---

Add the reconciler's scan: it queues a `run.reconcile` job for each run due a look or past its time limit, 200 at a time, and gives a queued run that lost its `run.dispatch` job another. The server does not schedule it yet.
