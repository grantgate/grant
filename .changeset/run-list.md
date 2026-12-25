---
'@grantgate/server': minor
---

`GET /api/v1/runs` lists a project's runs for a signed-in member, newest first and a page at a time, with
filters by status, action and environment. `status=awaiting_approval` lists every project's waiting runs.
