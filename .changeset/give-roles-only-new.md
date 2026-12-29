---
'@grantgate/server': minor
'@grantgate/db': patch
'@grantgate/web': patch
---

Adding someone on the Access page no longer replaces roles another admin gave them since the list was read.
`PUT /api/v1/projects/{project}/access/{userId}` takes `onlyNew: true`, which gives the roles only if the person
holds none in the project at the moment they are written, and otherwise answers 409 `access.changed` with
nothing written. Left out, the route does what it did. The dashboard sends it when it adds someone, reads the
list again when refused, and says that they were given roles meanwhile.
