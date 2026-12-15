---
'@grantgate/db': patch
---

Use read-committed isolation explicitly for PostgreSQL configuration publication so changed actions invalidate approval requests committed while publication waited for the project lock.
