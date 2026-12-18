---
"@grantgate/core": patch
"@grantgate/auth": patch
---

Bind callback token verification to the stored run identity and credential hash. Reject unusable stored token hashes without causing a verifier error, and reject a shared repository row if its identity or hash changes during verification.
