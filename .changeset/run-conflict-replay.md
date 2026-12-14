---
'@grantgate/server': patch
---

Recheck run idempotency before reporting a lock, rerun, or stale-revision conflict. If a concurrent request already saved the same key, apply the existing replay and request-body checks instead.
