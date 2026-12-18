---
"@grantgate/db": patch
---

Add a PostgreSQL repository operation for committing a guarded callback result with its audit event. The operation matches run, project ownership, version, credential hash and a millisecond deadline, samples database time, and serializes successful results with run admission. Contended locks are retryable. It is not connected to callback routes or dispatch; SQLite and D1 behavior is unchanged.
