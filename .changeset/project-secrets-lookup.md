---
'@grantgate/server': patch
'@grantgate/connector-http': patch
---

A run is sent, and followed up, with the secret values its project keeps for the action's connection, then the
connection's own. A project value is used by nothing else, and one that cannot be opened stops the run rather
than giving way to the connection's.
