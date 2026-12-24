---
"@grantgate/core": patch
"@grantgate/db": patch
"@grantgate/server": patch
"@grantgate/cli": patch
---

Add an `events` callback line only through the store's new `appendCallbackEvent`, one guarded database write that checks the credential, the project and release, the token deadline and the 15-minute grace against the database clock, which also stamps the event. The grace is judged on the database clock, counted from the earlier of the run's finish time and the audit event of its current status. For runs finished through the guarded `finish` callback it is independent of app clock skew; runs finished by other paths, such as dispatch, reconcile or cancel, still carry an app clock completion time until those writes move too. A token replaced or expired mid-request writes nothing. When the write is not confirmed, `events` answers 503 `run.busy` and `grant run event` sends it again like `run finish`, so a line can appear twice rather than be lost. The 503 title is now `Not confirmed, send it again`. `CallbackPorts` no longer takes `runs`, its `results` must also implement `appendCallbackEvent`, and every `CallbackResultIssue` names its `operation`, `finish` or `events`. The callback routes are still not mounted by the server entry point.
