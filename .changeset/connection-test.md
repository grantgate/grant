---
'@grantgate/connector-sdk': minor
'@grantgate/connector-github': minor
'@grantgate/connector-google-chat': minor
'@grantgate/db': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

Test a connection. A connector may now offer `test(ctx)`, which checks a connection against its provider and says, for each check, what is wrong and how to fix it. GitHub signs in as the App with a JWT signed from the stored key (never one cached from a key since replaced), says where the App is installed, and warns when it is installed nowhere or has no webhook secret. Google Chat checks the settings buttons and replies need (a connection that only posts to incoming webhooks gets a warning, not a failure) and that the service account signs in. `POST /api/v1/connections/{id}/test` runs it with the connection's secrets opened from the vault and every request through SafeFetch, and records the connection's status (`ok`, `degraded` or `error`), the first problem and when it was checked, without changing its version, so a test never makes someone's edit stale. The connection page has a Test button that shows each check. The fake GitHub in `@grantgate/connector-sdk/testing` answers `GET /app` and `GET /app/installations`.
