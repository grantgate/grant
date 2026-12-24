---
'@grantgate/connector-github': patch
---

When GitHub's primary rate limit is used up, wait until it resets (`x-ratelimit-reset`) rather than a guess, for lookups as well as dispatches.
