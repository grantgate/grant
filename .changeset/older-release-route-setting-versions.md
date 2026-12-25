---
'@grantgate/db': minor
'@grantgate/server': patch
---

Saving the older release route's repositories takes the version that was read, as `If-Match`, so that one
owner cannot undo another's save unseen. The log says what each repository was mapped to before and after.
