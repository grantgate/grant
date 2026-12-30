---
'@grantgate/core': patch
'@grantgate/server': patch
---

Cards and routes say which environments the release has reached, and `GET /releases/{id}` gives them as
`deployments`. Every place that judges a release now reads them; conditions in rules and buttons do not yet.
