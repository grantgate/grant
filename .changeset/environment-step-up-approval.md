---
'@grantgate/db': patch
'@grantgate/server': patch
---

Expire waiting approvals for an environment when its step-up requirement changes, so a new request must meet the current authentication policy.
