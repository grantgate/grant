---
'@grantgate/server': patch
'@grantgate/db': patch
'@grantgate/config-model': patch
'@grantgate/web': patch
---

Changing where a connection sends its secrets now says first how many secret values that projects keep for it
would be removed, and goes on when the request names that number in `confirmRemovedProjectSecrets`. Each value
removed with a changed address or a deleted connection is recorded in the audit log as `secret.deleted`.
