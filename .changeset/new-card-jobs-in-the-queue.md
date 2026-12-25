---
'@grantgate/core': minor
'@grantgate/db': minor
---

`announceRelease` takes `newCard` to ask for a release card to be posted again. In the job queue, a job may be
added once by its id (`onDuplicate: 'once'`), the payload of a running job replaced (`amendJob`), and an open
job found by how its dedupe key starts (`hasOpenJob`).
