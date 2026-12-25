---
'@grantgate/core': patch
'@grantgate/server': patch
---

A chat that asks Grant to slow down no longer uses up a card job's attempts, or holds up other channels. The
channel waits in a job of its own, and the server sends it nothing meanwhile, waiting longer each time the chat
names no time. A card that would have to wait past an hour from the first refusal is not sent, and its job says
so.
