---
'@grantgate/server': patch
---

Put what running a run takes in one place: the `run.dispatch` and `run.reconcile` handlers, the reconciler's
scan and what the run callbacks are answered from, each by the process's role. The server does not call it
yet, so it still sends no run and takes no callback.
