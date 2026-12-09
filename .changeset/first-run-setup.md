---
'@grantgate/server': minor
'@grantgate/web': minor
---

Set up a new instance from the browser. On first start the server logs a one-time link (`/setup#token=grant_setup_…`, valid for 24 hours and replaced on every restart until setup completes); whoever opens it, signs in with GitHub, Google or an OIDC provider and adds a passkey becomes the instance admin and owner of the first organization. Login providers are set with the `GRANT_AUTH_*` variables, `GRANT_SETUP_TOKEN` presets the token for automation, and `GRANT_TRUST_PROXY` says how many proxies to trust for the client address. The server now opens its database at start, serves Better Auth under `/api/auth`, and adds `GET`/`POST /api/v1/setup` and `GET /api/v1/me`; `/api/v1/meta` reports `setupRequired` and the sign-in providers. The dashboard has sign-in and setup pages.
