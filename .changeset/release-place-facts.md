---
'@grantgate/core': minor
'@grantgate/db': minor
'@grantgate/server': minor
---

`GET /api/v1/releases/{releaseId}/actions` gives each environment's `color` and `order`, and `lastSucceeded`: the run that succeeded there and ended last, of any release and action. It is not what is deployed there.
