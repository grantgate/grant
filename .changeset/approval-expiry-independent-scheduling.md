---
'@grantgate/server': patch
---

Run approval expiry independently of connection checks and job retention so slow maintenance does not delay approval lock cleanup. Shutdown still waits for both schedulers within the shared grace period.
