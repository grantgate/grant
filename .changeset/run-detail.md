---
'@grantgate/server': minor
---

`GET /api/v1/runs/{runId}` and `GET /api/v1/projects/{project}/runs/{number}` give a signed-in member one run:
its inputs that are not secret, its result, where it runs, and its latest events.
