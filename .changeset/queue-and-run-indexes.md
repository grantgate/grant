---
'@grantgate/db': patch
'@grantgate/server': patch
---

On Postgres, claiming jobs, finding what succeeded last in each environment and listing the runs that wait for approval no longer read the whole job or run table. The upgrade builds the indexes for this as the server starts. While it does, writes to runs wait, and writes to jobs too from a little later; reads go on, except that reads of jobs wait for the moment at its end when the old index is dropped.
