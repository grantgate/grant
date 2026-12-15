---
'@grantgate/core': patch
---

Keep recurring freezes active when a time-zone rollback crosses midnight. Compare starts on both local dates by their actual instants, not by date order. Run admission and dispatch behavior are unchanged.
