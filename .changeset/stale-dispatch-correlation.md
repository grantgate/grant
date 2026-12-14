---
'@grantgate/core': patch
---

Discard stale correlation timeouts and reschedules when the run changes during lookup. A lookup from an older dispatch no longer overwrites the next lookup time or releases the lock of a newer dispatch.
