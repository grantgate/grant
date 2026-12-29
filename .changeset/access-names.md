---
'@grantgate/server': minor
'@grantgate/db': patch
---

A project's access list now names each person (`name`, `email`) and who granted them (`grantedByName`), with
nulls when an account is gone, looked up for the whole list in one go; the answer of `PUT` on project access
carries the same fields. `GET /api/v1/projects/{project}/access/people?email=` finds the one member of the
organization with exactly that account email, for someone with `project.access.manage` in the project,
answering `{ userId, name, email }` with `cache-control: no-store`; an invalid, repeated, oversized or
unstorable address is refused with 422, and no member with that account email anywhere on the server (including
an account in another organization) gets the same 404 `access.not_a_member` with a hint to invite them. Neither
the lookup nor the list goes into the audit log. `@grantgate/db` adds `memberByEmail` and
`listProjectAccessPeople` to `ProjectRoleStore`.
