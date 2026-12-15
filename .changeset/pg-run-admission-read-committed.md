---
'@grantgate/db': patch
---

Use read-committed isolation explicitly for PostgreSQL run admission so it sees changes to project role bindings committed before it acquires the project lock.
