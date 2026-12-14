---
'@grantgate/server': patch
---

Return a retryable `503 run.replay_unavailable` when the initial run idempotency lookup fails. Clients can retry using the same key and request body.
