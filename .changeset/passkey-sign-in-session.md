---
'@grantgate/auth': minor
'@grantgate/server': patch
---

A passkey sign-in records on its session when the passkey proved it (`auth_session.passkey_at`). Made while
signed in, it ends the session it replaces and keeps the organization the person works in, and a passkey of
another account is refused.
