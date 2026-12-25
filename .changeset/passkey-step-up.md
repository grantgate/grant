---
'@grantgate/auth': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

**Breaking:** step-up is now a passkey confirmation from the last 5 minutes. A recent sign-in with a provider no
longer counts. It is needed to publish or approve a change to a protected environment, to start, approve or
reject a run that needs step-up, and to set the secret of the older release route. Cancelling a run needs none.

Before upgrading, ask the people who do these to add a passkey (Passkeys, on the home page). A server with
`GRANT_AUTH_PASSKEY=false`, or a `GRANT_BASE_URL` browsers refuse passkeys on, now refuses all of them and says
so at start. New error codes: `auth.passkey_required` and `auth.passkey_unavailable`.
