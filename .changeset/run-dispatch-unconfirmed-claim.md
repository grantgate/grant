---
'@grantgate/core': patch
---

A dispatch claim whose write is not answered is read back, and given back when it was written: nothing was sent from it, so the run is sent later instead of staying marked as possibly sent.
