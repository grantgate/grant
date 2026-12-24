---
"@grantgate/core": patch
"@grantgate/db": patch
"@grantgate/server": patch
---

Record a `finish` callback result only through the store's guarded writer, which checks the run, its version, its credential, its project and release, and the database clock in the same write as the result and its audit event. A credential that expires, or a run that moves to another project or release, while the request is in flight records nothing and answers 401. `CallbackPorts` now requires `results`, the guarded writer of the same store as `runs`, and `onResultIssue`, which receives what the caller is not told: an unconfirmed write, a refusal behind a 401, or a run that could not be read back. When the write is not confirmed, `finish` answers 503 `run.busy`; sending the result again is safe because a recorded result is kept. `finish` and `events` answer 422 for text with NUL or unpaired surrogates. `finish` details over the audit limit are kept on the run and omitted from the event, and a failed PostgreSQL write names its SQLSTATE in the error. `EvaluatedCallbackResult` is now the core `CallbackResultEvidence`. The callback routes are still not mounted by the server entry point.
