---
'@grantgate/core': minor
---

Add a pure run approval decision evaluator for the recorded deadline and currently eligible approvers. Count each eligible voter once, discard votes from ineligible voters when evaluating quorum, and let an eligible voter who has not voted reject the run. This does not enable approval routes or enqueue dispatch.
