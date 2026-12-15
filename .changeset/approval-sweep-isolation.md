---
'@grantgate/db': patch
---

Use read committed for PostgreSQL approval expiry so concurrent sweeps and replays do not abort when another replica already expired the request.
