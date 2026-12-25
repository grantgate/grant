---
"@grantgate/core": patch
"@grantgate/db": patch
---

The store can move a run to running because its workflow reported, in one write that checks the run token, its
deadline on the database's clock and the run's project and release as a result write does. A run read from the
store now says which revision admitted it, and an event can keep the status a report gave. No route uses these
yet.
