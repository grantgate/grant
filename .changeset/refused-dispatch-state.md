---
'@grantgate/core': patch
---

Clear a refused dispatch attempt's callback credential and execution deadline when releasing the claim for retry. A later attempt issues its own credential and deadline.
