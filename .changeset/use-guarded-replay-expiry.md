---
"@grantgate/server": patch
"@grantgate/db": patch
---

Use the guarded repository operation when an HTTP replay refreshes an overdue approval. A session, access, or scope change before the write cannot expire the previous run. Recheck the authorized run before returning its status and preserve the existing approval deadline clock.
