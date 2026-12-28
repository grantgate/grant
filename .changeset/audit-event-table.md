---
'@grantgate/db': patch
'@grantgate/server': patch
---

The upgrade adds the table that will hold the audit log of an organization. Its triggers let the server add events and seal them, and refuse to change or remove one unless its organization is deleted. Nothing writes to it yet.
