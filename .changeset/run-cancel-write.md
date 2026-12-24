---
'@grantgate/config-model': patch
'@grantgate/db': patch
---

Add the database write that cancels a run which has not been sent to a provider, for runs that await approval, are blocked, or are queued and not yet claimed by a dispatch. In one write it cancels the run, records who cancelled it, and stops its pending dispatch job. No route or screen calls it yet.
