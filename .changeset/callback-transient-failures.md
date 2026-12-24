---
"@grantgate/core": patch
"@grantgate/db": patch
"@grantgate/server": patch
---

Make transient callback failures clearer. A run that cannot be read while its token is checked now answers 503 `run.busy`, so the CLI sends the request again, and is reported as `unread` with operation `authenticate`; that issue's `runId` is untrusted. A run that settled during the last `finish` attempt answers 409, not 503. The SQLite callback writers name the SQLite result code of a failure, and on embedded SQLite (better-sqlite3) report `SQLITE_BUSY` as busy with nothing recorded; D1 errors carry no code, so D1 contention stays an unknown outcome. The callback routes are still not mounted by the server entry point.
