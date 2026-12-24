---
'@grantgate/db': patch
'@grantgate/server': patch
---

Add the write that ends a run the dispatch preflight refused: it becomes `dispatch_failed` without ever being sent, its lock is released, and its result says why and what to do. No dispatch is turned on.
