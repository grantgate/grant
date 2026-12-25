---
"@grantgate/core": patch
"@grantgate/db": patch
---

The store can tick an item of a running checklist in one write that checks the person again. Ticks of
different items made at once are all kept. No route uses it yet.
