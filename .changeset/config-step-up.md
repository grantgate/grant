---
'@grantgate/server': patch
---

Publishing or approving a configuration change that can affect a protected environment now needs step-up, a
passkey confirmation from the last 5 minutes. Without one the request is answered `403` and nothing is changed;
confirm and send the same request.
