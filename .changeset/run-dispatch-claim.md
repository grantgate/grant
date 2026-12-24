---
'@grantgate/core': minor
'@grantgate/db': minor
---

Bind the dispatch claim to what a run was judged from: a time window on the database's clock, the published revision, the release and connection rows, and the rerun rule, all checked in the claim write on SQLite, D1 and PostgreSQL. `dispatchRun` answers `rejudge`, having sent nothing, when any of it no longer holds. `getDispatchState` tells whether a queued run's project is archived and whether the rerun rule still allows it. No dispatch is turned on.
