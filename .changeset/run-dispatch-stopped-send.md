---
'@grantgate/core': minor
---

A send that Grant shuts down before anything left is no longer counted against the run's four dispatch attempts, and no longer ends a run on the last of them: the claim is given back. `dispatchRun` takes `stopping`, and `spentDispatchAttempts` counts the attempts a run has used.
