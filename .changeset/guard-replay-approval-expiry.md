---
"@grantgate/db": patch
---

Add a guarded repository operation to expire a matching overdue run approval only with current session, project access, release ownership, and request evidence. Write the expiry event in the same transaction. The independent approval sweep and HTTP route are unchanged.
