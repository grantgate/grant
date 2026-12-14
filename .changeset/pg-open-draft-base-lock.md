---
'@grantgate/db': patch
---

On PostgreSQL, lock the project row when opening a draft so a concurrent publish cannot let the draft start from an obsolete base revision.
