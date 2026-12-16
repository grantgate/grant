---
"@grantgate/db": patch
---

Return no SQLite or D1 admission snapshot when a stored approval, queue, or dispatch timestamp decodes to an invalid date. Admission writes and idempotent replay are unchanged.
