---
'@grantgate/config-model': patch
'@grantgate/db': patch
---

The database can keep, on a connection, which projects may use it and whether its actions are sent only to a
protected environment. Nothing sets or enforces either yet. `connectionRefusal` judges them.
