---
'@grantgate/auth': patch
'@grantgate/server': minor
---

**Breaking:** making someone an owner or admin of an organization, by `update-member-role` or `invite-member`, now needs a passkey confirmation from the last 5 minutes. Lowering a role, or setting the one already held, needs none.

Before upgrading, ask the owners to add a passkey (Passkeys, on the home page). A server with `GRANT_AUTH_PASSKEY=false`, or a `GRANT_BASE_URL` browsers refuse passkeys on, can no longer make anyone an owner or admin.
