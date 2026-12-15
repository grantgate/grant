---
'@grantgate/db': minor
'@grantgate/server': patch
---

Require configuration publication to match the revision status the caller authorized as well as its version. A normal publish can no longer publish a revision that was concurrently submitted for approval.
