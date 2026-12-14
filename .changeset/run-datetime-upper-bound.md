---
'@grantgate/core': patch
'@grantgate/server': patch
---

Reject datetime inputs that exceed their configured upper bound by a fraction of a millisecond. Values exactly at the bound remain valid.
