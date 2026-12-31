---
'@grantgate/server': patch
---

`GET /api/v1/projects/{project}/secrets` lists the secret values a project keeps, without the values: for each,
its connection, version, fingerprint and who set it when. For project admins and builders, and the
organization's owners and admins, signed in to the dashboard.
