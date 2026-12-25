---
'@grantgate/server': patch
---

`GET /api/v1/projects/{project}` reads one project. `PATCH` renames one that has published nothing; after
that the name is `project.name` of its configuration, and `PATCH` says so.
