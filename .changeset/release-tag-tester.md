---
'@grantgate/core': patch
'@grantgate/server': patch
---

`POST /api/v1/projects/{project}/release-types/test` says which release type of the draft or of the published
configuration takes each tag, what is read from it, and why the others do not. `core` exports `matchTag`,
which announcing now asks too. A server process runs one such test at a time, and takes 30 a minute from a
person; past that it answers 429 and says when to send again.
