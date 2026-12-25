---
'@grantgate/server': minor
---

`GET /api/v1/connections/{id}/lookup/{resource}` lists what a connection offers to choose from: the
repositories of a GitHub connection for the organization's owners and admins, and a repository's workflows,
branches and tags for who configures a project.
