---
'@grantgate/db': patch
'@grantgate/server': minor
---

**Breaking:** `PUT /api/v1/projects/{project}/access/{userId}` now needs a passkey confirmation from the last 5 minutes to make someone `project_admin`, or for longer than they are one. Other roles, and taking roles away, need none. On a server without passkeys nobody can be given `project_admin` this way. A request let through on what the person already held answers `409 access.changed` and writes nothing if that changed while it ran. A user id written in capitals now names the same person: before, the roles were stored apart and changed nothing.
