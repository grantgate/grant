---
"@grantgate/db": patch
---

Return no PostgreSQL run admission snapshot when a stored approval, queue, or dispatch timestamp is not representable as a finite JavaScript date.
