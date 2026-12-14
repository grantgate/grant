---
'@grantgate/auth': minor
'@grantgate/db': minor
'@grantgate/server': minor
---

Members of an organization can hold project roles: `project_admin`, `builder`, `deployer`, `approver` and `viewer`. What a member may do in a project is now what their organization role allows together with the project roles they hold there, so a builder can write and publish a project's configuration and export it without being an organization admin. Project admins and the organization's owners and admins see and change who holds roles with `GET /api/v1/projects/{project}/access`, `PUT /api/v1/projects/{project}/access/{userId}` (`{"roles": [...], "expiresAt": ...}`, which replaces the user's roles; `expiresAt` is at most 30 days away, or null for no end) and `DELETE /api/v1/projects/{project}/access/{userId}`; only members of the organization can be given roles, and each change is logged as `project.role.changed`. `GET /api/v1/projects/{project}/me` tells anyone in the organization their roles and permissions in a project. A member who creates a project becomes its `project_admin`. `@grantgate/auth` adds `permissionsOfProjectRoles`, and `@grantgate/db` adds the `role_binding` table and `ProjectRoleStore`, and `createProject` can write the creator's binding with the project.
