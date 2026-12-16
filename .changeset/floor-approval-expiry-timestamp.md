---
"@grantgate/db": patch
"@grantgate/server": patch
---

Keep approval expiry timestamps at or after run creation when the expiry clock is behind. The original approval deadline still determines whether the run is due to expire.
