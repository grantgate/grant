---
'@grantgate/core': patch
'@grantgate/server': patch
---

Release card logs and job rows no longer carry the text of a driver error, or of an expression or template engine error that can quote release values. A route that cannot be evaluated is logged with its expression code. A route that fails unexpectedly is logged with its class, and a card job that is stopped still logs what failed on its other channels.
