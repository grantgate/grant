---
'@grantgate/db': patch
'@grantgate/server': patch
---

Where the server cannot open its SQLite database because a path is refused, it now says which paths, what the
system answered for each and which uid it runs as, where it only said to check `GRANT_DATABASE_URL`. It also
stops at start on a database that SQLite may only read, where it started and failed at the first write.
