---
'@grantgate/config-model': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

Create, list and revoke project CI tokens (`grant_ci_`) from the dashboard's new Tokens page, or with `GET`/`POST /api/v1/tokens` and `DELETE /api/v1/tokens/{id}`. Owners and admins of the organization can manage them. A token can announce releases (`release.create`, the default) and optionally run actions (`action.run`), lasts 1 to 365 days (90 by default), and is shown once: Grant keeps only its SHA-256 hash, a short prefix and its last four characters. `GET /api/v1/projects` lists the organization's projects. `@grantgate/config-model` now exports `PERMISSIONS` and `CI_TOKEN_SCOPES`.
