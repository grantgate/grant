---
'@grantgate/db': patch
'@grantgate/server': patch
---

Expire pending run approvals when their environment's approval policy changes, including when an action overrides an environment default. Equivalent duration units and reordered approver lists do not count as changes. Approvals for other environments and edits that only change presentation are unaffected.
