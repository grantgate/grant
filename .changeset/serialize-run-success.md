---
'@grantgate/db': patch
---

On PostgreSQL, recording a run as succeeded now waits for the project's run lock, so a late success cannot commit while a rerun is being admitted against the old history.
