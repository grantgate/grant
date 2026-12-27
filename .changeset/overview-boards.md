---
'@grantgate/server': patch
'@grantgate/db': patch
---

`GET /api/v1/overview/running` and `GET /api/v1/overview/environments` answer what the front page of an organization shows. Postgres gets an index for the newest run of an environment.
