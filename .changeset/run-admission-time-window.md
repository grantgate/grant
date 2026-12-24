---
'@grantgate/db': minor
---

Allow a run admission to carry a half-open time window checked by the database clock. When the time check fails, the run, its event and its job are not written. An admission with a window also expires the overdue approvals in its way, judged by the database clock, unless it carries session evidence: that one leaves them to the background sweep.
