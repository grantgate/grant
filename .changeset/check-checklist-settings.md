---
'@grantgate/connector-manual': patch
'@grantgate/core': patch
'@grantgate/server': patch
---

Validating, publishing and approving a configuration now refuses a `manual.checklist` action that no run could be started with, naming the setting. Importing and exporting only warn. `readChecklist` also answers the `path` of the setting it refuses.
