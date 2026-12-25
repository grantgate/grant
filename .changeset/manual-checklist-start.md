---
'@grantgate/connector-manual': minor
'@grantgate/connector-sdk': patch
'@grantgate/core': patch
'@grantgate/server': patch
---

A queued run of a `manual.checklist` action starts running, with the time limit of its action, instead of being ended as one that nothing can run. A checklist whose settings cannot be worked through ends as `dispatch_checklist_invalid` and says which setting to fix. No server delivers these jobs yet.
