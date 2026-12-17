---
"@grantgate/db": patch
"@grantgate/server": patch
---

Add an internal session-guarded run admission path. When trusted web session evidence is supplied, the write rechecks session identity, working organization, and the observed lifetime bound. No web route or dispatch worker is enabled by this change.
