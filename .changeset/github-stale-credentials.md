---
'@grantgate/connector-github': patch
---

A refusal of an app JWT or an installation id that Grant had cached is now marked as one that may be tried again, since the cached value is dropped and the next call gets it anew. A run that could not be sent for this reason is sent by the retry. A value made for the call itself is refused as before.
