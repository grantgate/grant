---
'@grantgate/auth': minor
'@grantgate/server': patch
---

A person who has a passkey can add, rename or remove one only after confirming with a passkey in the last five
minutes. Removing one ends the confirmation of their other sessions; where none is left, those sessions sign in
again before adding one.
