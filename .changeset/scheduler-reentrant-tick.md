---
'@grantgate/server': patch
---

Prevent overlapping maintenance ticks when a task requests a tick as it starts. Nested tick requests are no-ops, so a task can await them without deadlocking. Later tasks still wait for earlier tasks to finish.
