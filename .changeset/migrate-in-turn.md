---
'@grantgate/db': patch
'@grantgate/server': patch
---

Servers that start together on a Postgres that needs an upgrade no longer fail on what another one has just made. One migrates while the others wait, and one that has waited 10 seconds says so in its log. A server that is told to stop while it waits or migrates stops at once, also where node runs as PID 1 without an init.
