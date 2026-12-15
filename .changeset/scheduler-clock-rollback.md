---
'@grantgate/server': patch
---

Resume scheduled maintenance on the next tick if the wall clock moves behind the last run, rather than waiting for the clock to catch up.
