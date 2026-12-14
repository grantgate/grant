---
'@grantgate/db': patch
---

Require the organization to own the project when opening a draft. Do not return an existing draft for the wrong organization, and report a changed published base before a conflict with a draft opened on that newer base.
