---
'@grantgate/config-model': minor
'@grantgate/core': minor
'@grantgate/db': minor
'@grantgate/server': minor
---

`GET /api/v1/runs` and `GET /api/v1/runs/{id}` say of a run with no start time whether it never ran, has not
run yet, or is not known, in a new field `unstarted`: `never`, `not_yet`, `not_known`, or null for a run that
started.
