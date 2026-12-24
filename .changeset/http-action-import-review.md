---
'@grantgate/core': patch
'@grantgate/server': patch
---

The import review shows where each HTTP action goes, instead of nothing: its method, with its path on the
host of its connection, or the connection's base URL when it has no path.
