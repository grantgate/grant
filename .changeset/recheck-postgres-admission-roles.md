---
"@grantgate/db": patch
"@grantgate/server": patch
---

Recheck project roles after writing a run, its event, and its jobs on PostgreSQL. If a role expired during admission, roll back the run and any approval expiry performed by that transaction.
