---
'@grantgate/server': minor
---

Add `POST /api/v1/runs/{runId}/reject`, which lets an eligible approver reject a run awaiting approval, with a required comment. One rejection closes the run and releases its lock. Approving a run is not available yet.
