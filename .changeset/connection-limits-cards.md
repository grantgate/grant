---
'@grantgate/server': patch
'@grantgate/web': patch
---

A project that may not use a connection gets no card through it, none new and none updated, and a message in
chat tells nothing of it there. The connection’s lists are refused for it, and no value of a secret is set for
it: one kept from before is sent nowhere and can still be deleted. The channels page and the secrets page say
so.
