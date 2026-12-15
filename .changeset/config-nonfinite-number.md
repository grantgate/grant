---
'@grantgate/config-model': patch
'@grantgate/server': patch
---

Reject non-finite configuration numbers during validation and draft saves. Report numeric overflow instead of silently storing it as null or failing later while calculating a configuration diff.
