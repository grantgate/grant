---
'@grantgate/server': patch
---

Checking and publishing a configuration now warns when nobody among the members can run an action (CFG-700),
or too few can approve a run of it (CFG-713). Like other warnings, publish with `acknowledgeWarnings: true`.
