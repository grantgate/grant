---
'@grantgate/server': patch
---

Return `503 run.write_unconfirmed` when run admission cannot confirm the write outcome. Retry with the same idempotency key and request body because the run may already have been saved.
