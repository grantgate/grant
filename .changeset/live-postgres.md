---
'@grantgate/db': patch
'@grantgate/server': patch
---

On PostgreSQL, what one process wrote is told to the others through `NOTIFY` and `LISTEN`. A process that
listens holds two more connections, one to listen on and one to send on, as it asks through the second whether
it still hears; one that only writes holds one. Through a pooler in transaction mode
(PgBouncer, for one) nothing arrives, which the server warns of.
