---
'@grantgate/server': patch
---

Add the handler of `run.reconcile` jobs: it looks for the run of an uncertain dispatch, follows a running run through its connector and ends a run past its time limit. A server without the run’s connector records why it could not ask, and keeps looking. The server does not register it yet.
