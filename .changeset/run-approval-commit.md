---
"@grantgate/db": patch
---

Add an atomic storage write for a run approval that is still short of the quorum: it records the vote and leaves the run waiting. No approval endpoint or dispatch job is enabled.
