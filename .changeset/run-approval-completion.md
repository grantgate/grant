---
"@grantgate/db": patch
---

Add an atomic storage write for the run approval that completes the quorum: it records the vote, queues the run and creates its dispatch job, unless the time window has closed or the rerun rule now refuses the run. No approval endpoint or dispatch handler is enabled.
