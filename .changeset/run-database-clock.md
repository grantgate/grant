---
"@grantgate/core": patch
"@grantgate/db": patch
"@grantgate/server": patch
---

Time runs by the database's clock. Dispatch and reconcile take the token deadline, run timeout, finish, retry and audit times from it, and the callback routes check the token against it, so an app server whose clock differs no longer makes a token live too short or too long. `DispatchPorts.clock` and `CallbackPorts.clock` are now an async `StoreClock`, which the store's new `databaseTime()` provides. When it cannot be read, a callback answers 503 `run.busy` and dispatch throws before claiming the run; once the provider was called or asked, the outcome is recorded with the last time read instead. The `waiting` and `pending` outcomes now carry `afterMs`. Dispatch and the callback routes are still not wired in the server entry point.
