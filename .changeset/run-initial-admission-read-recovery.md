---
'@grantgate/server': patch
---

Return retryable problems when run admission cannot load a release, its project, or project access. A matching idempotency key does not bypass access checks when these reads fail.
