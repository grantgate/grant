---
'@grantgate/cli': patch
'@grantgate/core': patch
'@grantgate/db': patch
'@grantgate/server': minor
---

Cancel by hand a run that Grant may already have sent and cannot tell whether it started. `POST /api/v1/runs/{runId}/cancel` takes `"confirmMayStillBeRunning": true` 60 seconds or more after Grant began sending the run, and releases the run's lock. A report that arrives afterwards does not revive the run: it is noted on it, and `grant run finish` says that the run was not changed.

A server that was paused after claiming a run now checks the claim's age before it hands the run to the connector, which makes sending a cancelled run much less likely, not impossible.
