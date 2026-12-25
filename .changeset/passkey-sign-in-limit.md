---
'@grantgate/auth': patch
'@grantgate/server': patch
---

Passkey sign-in takes up to 20 requests in 10 seconds from one address instead of 3, so that several people
behind one office address can use it at the same time. Sign-in with a provider is unchanged.
