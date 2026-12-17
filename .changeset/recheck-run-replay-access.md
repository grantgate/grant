---
"@grantgate/db": patch
"@grantgate/server": patch
---

Recheck session and project access for matching run replays, and require the stored run and release to still belong to the requested project. Return a retryable error instead of serving a stale row if the scoped reread fails.
