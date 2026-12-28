---
'@grantgate/server': minor
'@grantgate/auth': minor
---

Owners and admins can read who is in the organization: `GET /api/v1/org/members` lists its members. **Breaking:** `list-members` under `/api/auth/organization/` no longer answers over HTTP.
