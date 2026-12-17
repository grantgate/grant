---
"@grantgate/db": patch
"@grantgate/server": patch
---

Use the account's current verified email for run allowlists and CEL input visibility. Recheck that email evidence in the admission write so a changed or unverified address cannot authorize the run.
