---
'@grantgate/core': patch
'@grantgate/server': patch
---

Announcing a release no longer queues a `release.enrich` job, which nothing ran and which stayed in the queue
for ever. The server finishes those already queued, and job retention then removes them.
