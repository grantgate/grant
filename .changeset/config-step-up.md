---
'@grantgate/server': patch
---

Publishing or approving a configuration change that can affect a protected environment now needs a sign-in from the last 5 minutes. An older session is answered `403 auth.step_up_required` and nothing is changed; sign in again, choose the organization again if you belong to several (on the home page, or with `POST /api/v1/me/active-org`), and send the same request.
