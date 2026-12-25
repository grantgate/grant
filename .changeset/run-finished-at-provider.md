---
'@grantgate/core': patch
'@grantgate/server': patch
---

A run that the reconciler settles records when its provider says it finished, where that is between the run's start and now, rather than when Grant noticed. The 15 minutes in which a finished run still takes log events from its workflow then count from that time, so they end earlier.
