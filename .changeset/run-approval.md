---
'@grantgate/server': minor
---

Add `POST /api/v1/runs/{runId}/approve`, which lets an eligible approver approve a run awaiting approval, with an optional comment. The approval that reaches the quorum queues the run, unless the status of the release, the rerun policy of the action, a freeze or business hours forbid it; queued runs do not dispatch yet. Approvals and rejections share one limit of 30 decisions per person per minute.
