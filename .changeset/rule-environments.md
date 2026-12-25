---
'@grantgate/config-model': patch
'@grantgate/server': patch
---

Publishing now warns (CFG-712) of a rule limited to some environments that names an action with none. A run
of such an action has no environment, so the rule never applied to it.
