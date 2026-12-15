---
'@grantgate/server': patch
---

Authorize configuration publish requests before reading the body. Refresh access after the upload, before deciding whether to publish or submit for approval.

Compare a draft with its exact base revision, refusing publication when the base changed or cannot be read.
