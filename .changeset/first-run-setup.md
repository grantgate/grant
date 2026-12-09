---
'@grantgate/server': minor
'@grantgate/web': minor
---

Set up a new instance from the browser. On first start the server prints a one-time link (`/setup#token=grant_setup_…`, valid for 24 hours) on standard output, outside the structured log; every start and every replica prints its own, and each works until it expires or setup completes. Whoever opens one, signs in with GitHub, Google or an OIDC provider and adds a passkey becomes the instance admin and owner of the first organization. Login providers are set with the `GRANT_AUTH_*` variables, `GRANT_SETUP_TOKEN` presets the token for automation (it is never printed), and `GRANT_AUTH_PASSKEY=false` turns passkeys off on the server, and `GRANT_TRUST_PROXY` (`false`, `0` or a number of proxies) says how many proxies to trust for the client address. The server now opens its database at start, serves Better Auth under `/api/auth`, and adds `GET`/`POST /api/v1/setup` and `GET /api/v1/me`; `/api/v1/meta` reports `setupRequired` and the sign-in providers. The dashboard has sign-in and setup pages.
