---
'@grantgate/server': patch
'@grantgate/db': patch
---

A connection secret is used only while the connection is as it was when its address was read. A change in
between, such as a new base URL with its secrets typed again, now stops the request before anything is sent,
and a run is sent again with the connection as it is then.
