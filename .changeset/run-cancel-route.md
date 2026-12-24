---
'@grantgate/auth': patch
'@grantgate/server': minor
---

Add `POST /api/v1/runs/{runId}/cancel`, which cancels a run that has not been sent to a provider and releases its lock. The person who asked for the run can cancel it, as can project admins and organization owners and admins.
