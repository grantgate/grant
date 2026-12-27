---
'@grantgate/server': patch
---

`GET /api/v1/releases/{releaseId}/actions?config=draft` answers what a release would offer if the open draft
were published, to who may configure the project: `blocked` is what the draft and other runs refuse everyone
with, and `blockedForYou` why the reader could not press it. It counts with the reader's checks of a
configuration. The read now also gives `draftVersion`, null by the published configuration.
