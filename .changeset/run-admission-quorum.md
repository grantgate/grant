---
'@grantgate/server': patch
---

Reject new run requests that require more eligible approvers than are currently available, before creating the run or reserving its lock. An accepted request remains replayable; the feasibility check does not authorize or record an approval.
