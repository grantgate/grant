---
'@grantgate/config-model': patch
'@grantgate/server': patch
---

Give each environment without `policies` its own required approvals: 1 when protected, 0 otherwise. The value could be taken from another environment, in the same document or in one read earlier. An unprotected environment could then require 1, and a protected one could be refused at publish with CFG-601.

Stored documents are not rewritten. Check `policies.approvals.required` on unprotected environments in published configurations, open drafts and saved exports, and set it to 0 where no approval was intended. Publishing the corrected value expires that environment's waiting approvals.
