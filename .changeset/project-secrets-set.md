---
'@grantgate/server': patch
---

`PUT /api/v1/projects/{project}/secrets/{connectionId}/{name}` sets or replaces a secret value a project keeps
for one connection, as the caller saw both. A name that an action can read on the way to a protected
environment takes a project admin and a fresh passkey confirmation. Each value written is recorded in the audit
log as `secret.written`.
