---
'@grantgate/core': minor
---

Expose the required approval count and configured duration without calculating an absolute deadline. This allows callers to start the duration using the admission clock at the write boundary. Existing deadline calculation and run admission are unchanged.
