---
"@grantgate/db": patch
"@grantgate/server": patch
---

A comment on approving, rejecting or cancelling a run is counted in characters as the request is checked, so a
long one with emoji is stored instead of answering that the database is busy.
