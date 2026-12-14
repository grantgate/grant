---
'@grantgate/server': patch
---

When run admission cannot load the published configuration, return a retryable `503 run.snapshot_unavailable`. Retry with the same idempotency key and request body.
