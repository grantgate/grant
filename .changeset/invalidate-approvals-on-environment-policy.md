---
'@grantgate/db': patch
'@grantgate/server': patch
---

Expire waiting run approvals when publication changes the protection status of their selected environment. Cosmetic environment changes do not expire approvals.
