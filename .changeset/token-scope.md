---
'@grantgate/core': patch
'@grantgate/server': patch
'@grantgate/web': patch
---

A CI token is no longer offered, or given, `action.run`: starting a run takes a signed-in person, so such a token
was refused as not signed in. Announce the release with the token and have a person press the button. Tokens made
earlier work as before, and the Tokens page says that their `action.run` has no use yet.
