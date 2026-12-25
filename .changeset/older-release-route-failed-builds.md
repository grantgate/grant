---
'@grantgate/server': patch
---

The older release route records a failed build without what a release cannot keep (an artifact, a release
link, a value of the wrong kind or one a field cannot hold), instead of refusing it and leaving an earlier
release of the tag ready. A release that others keep writing is answered 503, to be sent again.
