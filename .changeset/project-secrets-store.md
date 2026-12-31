---
'@grantgate/db': patch
'@grantgate/server': patch
---

The database can keep a project's own secret values, each for one project and one connection. They are removed
when the connection is deleted or the address it sends secrets to changes.
