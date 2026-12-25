---
'@grantgate/server': patch
---

A stored configuration revision that is nested too deeply to check, or is not a configuration, is refused instead of answering 500. Restoring a revision asks again when the draft in the way was discarded meanwhile, and records the restore on a repeated request too.
