---
'@grantgate/server': minor
---

A request for an organization route may say which organization it is for with `X-Grant-Organization`. When the session now works in another organization, or in none, the server refuses it with 409 `auth.organization_changed` and the organization it works in now, instead of acting on that organization's project of the same slug. Requests without the header work as before.
