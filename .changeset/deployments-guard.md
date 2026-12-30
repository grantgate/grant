---
'@grantgate/core': patch
'@grantgate/db': patch
'@grantgate/server': patch
---

Where a condition reads where a release is deployed, a run is admitted and sent only while the release's
other runs still stand as they were judged: one that started or ended meanwhile has the run judged again.
