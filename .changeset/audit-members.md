---
'@grantgate/server': minor
'@grantgate/config-model': minor
'@grantgate/auth': minor
'@grantgate/db': minor
---

The audit log now records a member removed from an organization (`org.member.removed`, with the role they held)
and a member's organization role changed (`org.member.role_changed`, with the role before and after). Both name
the member by id as their subject and keep the caller's address and user agent, never the member's email
address or name. Project roles taken with a removed member, or left from before a person joined, are recorded
as `project.role.changed` with the roles they held there. A refused write (the last owner, no permission, no
passkey proof) and a write that leaves the stored role as it was record nothing.

On SQLite, a step that reads and then writes takes the write lock first, so it waits for another process that
is writing instead of failing.
