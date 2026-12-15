---
'@grantgate/db': minor
---

Allow a run admission to carry a half-open time window checked by the database clock. Guarded admissions leave overdue approvals to the background sweep and do not write a run, event or job when the time check fails. The HTTP API does not use this guard yet.
