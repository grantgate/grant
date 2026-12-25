---
'@grantgate/card-model': patch
'@grantgate/core': patch
'@grantgate/server': patch
---

Adds the job that shows a run on chat cards; nothing queues it yet. A run that waits for approval has a card
of its own. While it waits, the default card says how to approve or reject it through the REST API, as there
is no page or button for that yet.
