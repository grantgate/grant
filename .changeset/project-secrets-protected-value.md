---
'@grantgate/core': patch
'@grantgate/server': patch
---

Validating, publishing and approving now warn (`CFG-719`) where an action that can reach a protected
environment would newly send a value the project keeps of its own, and say who set it, when and its
fingerprint. Such a value may have been written before it was protected.
