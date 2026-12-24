---
'@grantgate/db': patch
---

Use read-committed isolation explicitly for PostgreSQL release, project role and setup writes, so a `repeatable read` default cannot make them decide from data read before their lock wait.
