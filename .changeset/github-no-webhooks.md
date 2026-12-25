---
'@grantgate/connector-github': patch
---

Stop saying that Grant takes GitHub's webhooks: it asks GitHub for a run's status. The workflow snippet's note
and the help of the webhook secret say so, and testing a connection without that secret no longer warns.
