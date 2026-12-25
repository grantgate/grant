---
'@grantgate/server': patch
---

Add the handler of `run.dispatch` jobs: it judges a queued run again, builds its request and sends it through its connector at most once.
