---
'@grantgate/core': patch
'@grantgate/server': patch
---

A run at its time limit is no longer decided by one failed read: a failure that may pass gets two more looks, each after the wait the provider asked for, up to 15 minutes, and an uncertain dispatch is searched for once more before it is timed out. A run found then is settled like any other. A run held past its limit records why. Where Grant cannot read what it needs to ask the provider, the run ends 2 minutes past its limit, however often its job had failed before.
