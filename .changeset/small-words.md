---
'@grantgate/web': patch
'@grantgate/words': patch
'@grantgate/server': patch
---

The Secrets list no longer says that a run uses a value through a connection that is turned off. A channel that
posts through a webhook is told, where its target is a URL, to write the name of the secret that holds it. A
release field or an action input with the key `constructor` is treated like any other. Thai: `Secret` is spelled
one way, and three sentences read more naturally.
