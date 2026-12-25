---
"@grantgate/server": minor
"@grantgate/core": patch
---

A signed-in person can tick the items of a running checklist with `POST /api/v1/runs/{runId}/checklist`, and
end a running run of result mode `manual` with `POST /api/v1/runs/{runId}/finish`, which the run callbacks
share. A checklist succeeds only with every required item ticked, unless its action says otherwise. A project
admin can always finish such a run as failed. Asking to cancel, approve or reject a running checklist now says
who can end it.
