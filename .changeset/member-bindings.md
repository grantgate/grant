---
'@grantgate/server': minor
'@grantgate/auth': patch
'@grantgate/db': patch
---

Someone who becomes a member starts with no project role: roles left by a removal under an earlier version are deleted as they join. A project whose creator was removed while the request ran is not created. Roles that go with a member are logged as `project.role.changed`. **Breaking:** `get-full-organization` under `/api/auth/organization/` no longer answers over HTTP, and `list-members` and `list-invitations` there answer owners and admins only.
