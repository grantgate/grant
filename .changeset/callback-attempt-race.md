---
'@grantgate/core': patch
---

Bind callback result writes to the authenticated dispatch attempt. Retry a concurrent write only while the same callback credential is still valid. This does not enable callback routes in production.
