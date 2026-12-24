---
"@grantgate/db": patch
---

Expiring a waiting or unstarted run no longer records a time before its readable creation and last-update times, so an approval can no longer appear after the expiry. An imported timestamp that cannot be read, such as one with a short offset like +07, is ignored and never copied into the finish time.
