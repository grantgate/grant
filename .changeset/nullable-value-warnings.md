---
'@grantgate/core': patch
'@grantgate/expression': patch
'@grantgate/server': patch
---

Publishing now warns of the plain case of a condition that fails over a null, such as
`event.run.durationSeconds > 240` in a route with nothing that could guard it. It is a warning only.
