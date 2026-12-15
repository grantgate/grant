---
'@grantgate/config-model': patch
'@grantgate/server': patch
'@grantgate/cli': patch
'@grantgate/core': patch
---

Report unsupported recurring-freeze cron expressions during configuration checks and publishing. Existing published revisions remain readable, and import checks report warnings instead of blocking transfer, and such revisions can still be exported; fix the listed cron fields before publishing a new revision. Run admission and dispatch are unchanged.
