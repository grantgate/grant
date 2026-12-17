---
"@grantgate/db": patch
"@grantgate/server": patch
---

Use a scoped current membership and role snapshot when evaluating a run request. On SQLite and D1, ignore noncanonical stored role expiry timestamps when reading run approval candidates or comparing admission evidence, consistent with the decision writer. On PostgreSQL, ignore out-of-range role expiries and preserve sub-millisecond expiration ordering for run decisions. Project role management is unchanged.
