---
'@grantgate/server': patch
'@grantgate/db': patch
---

`DELETE /api/v1/projects/{project}/secrets/{connectionId}/{name}` deletes a secret value a project keeps, as
the caller saw it, and records `secret.deleted`. Protected names are guarded as when they are set. A value the
published configuration reads stays while its connection keeps no secret of the name.
