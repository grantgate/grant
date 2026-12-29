---
'@grantgate/server': patch
'@grantgate/web': patch
---

The rest of what the dashboard changes is now sent for the person the page was opened for: connections,
creating, importing and exporting projects, API tokens, passkeys and first-run setup. If someone else has
signed in since, the server refuses it and the page says so. `POST /api/v1/setup` now refuses such a request
with 409 `auth.session_changed` and makes no organization, owner or instance admin.
