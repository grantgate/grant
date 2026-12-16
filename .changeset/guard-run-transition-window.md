---
"@grantgate/db": minor
---

Add an optional database-clock time window to run transitions. Refused transitions do not write run events or jobs. PostgreSQL also rolls back the transaction when the window closes during those writes. No production caller supplies a window yet.
