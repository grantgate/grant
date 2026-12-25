---
'@grantgate/web': minor
'@grantgate/server': patch
---

Where a change is refused for want of a recent sign-in, the dashboard offers to confirm with a passkey in place
and sends the same request again. The page holds still meanwhile, and sends nothing if it changed or was left.
