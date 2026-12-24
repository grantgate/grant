---
'@grantgate/server': patch
---

The dispatch preflight also judges the policy of the moment a run is about to be sent, at the database's time: freezes and business hours, visibility conditions and project rules, the approvals now required, the requester's access, the executor's connection and the rerun rule. No dispatch is turned on.
