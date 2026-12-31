---
'@grantgate/server': patch
'@grantgate/db': patch
'@grantgate/config-model': patch
'@grantgate/web': patch
---

The store refuses to write or delete a secret value of an archived project, and the audit log can record
`secret.written`, in preparation for setting a project's secrets.
