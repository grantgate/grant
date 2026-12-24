---
'@grantgate/db': patch
---

A run rejection that meets database contention now fails with `run.busy` instead of reading as changed evidence, and PostgreSQL waits briefly for the project's run lock. A failed rejection write names at most the database's error code, never the values it bound.
