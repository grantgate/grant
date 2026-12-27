---
'@grantgate/server': patch
---

A chat card whose post was answered with a `4xx` that is no plain refusal, such as a proxy's 408, is taken as
perhaps delivered and is not posted again. Before, any `4xx` counted as refused, so the card could be posted
twice.
