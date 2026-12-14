---
'@grantgate/core': minor
'@grantgate/server': patch
---

Check static action availability before refusing an unsupported calendar policy. Inapplicable actions now report a release or environment mismatch, while actions that need calendar evaluation still fail closed.
