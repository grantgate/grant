---
'@grantgate/db': patch
'@grantgate/server': patch
---

Expire waiting run approvals when a successful publish replaces an unreadable configuration. Since the old policy cannot be compared, requests must be submitted again under the repaired configuration.
