---
'@grantgate/db': patch
---

Share the existing project membership and binding snapshot checks used by run admission so other guarded writes can reuse them. Admission behavior is unchanged.
