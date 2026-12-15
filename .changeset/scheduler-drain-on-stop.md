---
'@grantgate/server': patch
---

Stop starting scheduled maintenance tasks during shutdown. Let the active task finish without starting the remaining tasks in its tick.
