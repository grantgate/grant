---
'@grantgate/connector-github': patch
---

Do not let a GitHub compatibility cache write failure hide an accepted dispatch or block an explicit older-server fallback. Warn about the cache without logging the underlying error text.
