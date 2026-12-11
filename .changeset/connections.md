---
'@grantgate/config-model': minor
'@grantgate/db': minor
'@grantgate/server': minor
---

An organization's connections, with write-only secrets. The new `connection` and `secret` tables keep each connection and its secrets sealed with envelope encryption: a data key of its own for every version of a secret, bound to the organization, the secret and the version, and wrapped by the active `GRANT_MASTER_KEY`. The server refuses to start while a stored secret was sealed with a key that `GRANT_MASTER_KEY` no longer holds (`KEK_MISSING`). `/api/v1/connections` lists them for every member and lets owners and admins create, change and delete them. A secret goes in as `secrets: {"NAME": "value"}` and only its name, version and fingerprint ever come back; a change names the `rowVersion` it read, so an update made from an older read changes nothing. A connection that a published configuration uses is not deleted, and the answer says where it is used. `GET /api/v1/connections/kinds` lists the kinds this server offers: GitHub and Google Chat for now. Checking, publishing, approving and checking an import now read a document's connection ids against the organization's connections (CFG-200, CFG-201), instead of finding none. `@grantgate/config-model` exports `CONNECTION_STATUSES`; `@grantgate/db` exports `ConnectionStore`.
