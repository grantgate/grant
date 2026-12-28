---
'@grantgate/server': patch
'@grantgate/auth': patch
'@grantgate/db': patch
---

An organization can no longer be left with no owner: on Postgres, two owners who left, or lowered each other, at the same moment both got through. Removing a member, by them or by someone else, now takes their roles in the organization's projects with them, so that someone invited back starts with none; a grant made while they are being removed is refused. Organizations with more than 100 members were told an owner could not leave although another owner was there, and the limit of 1,000 pending invitations now applies: before, it was never reached.
