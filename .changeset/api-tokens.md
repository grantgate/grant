---
'@grantgate/config-model': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

Create, list and revoke project CI tokens (`grant_ci_`) from the dashboard's new Tokens page, or with `GET`/`POST /api/v1/tokens` and `DELETE /api/v1/tokens/{id}`. Owners and admins of the organization can manage them. A token is scoped to announcing releases (`release.create`, the default) and optionally to running actions (`action.run`), which the CI endpoints check when they arrive; it belongs to one project, lasts 1 to 365 days (90 by default), and is shown once: Grant keeps only its SHA-256 hash, a short prefix and its last four characters. `GET /api/v1/projects` lists the organization's projects by slug, a page at a time, `GET /api/v1/me` says which organization the dashboard works in and what the person may do there, and `POST /api/v1/me/active-org` (with a chooser on the home page) picks the organization to work in. Organizations cannot be deleted for now. `@grantgate/config-model` now exports `PERMISSIONS` and `CI_TOKEN_SCOPES`, and is marked free of side effects so bundlers can drop what a caller does not use.
