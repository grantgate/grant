---
'@grantgate/db': patch
---

On Postgres, one page of a list of runs, releases or tokens reads about as many rows as it gives, however long the list is. A page of runs or releases read and sorted all of them, and a later page of tokens read every newer one.
