---
'@grantgate/core': patch
'@grantgate/server': patch
---

An uncertain dispatch keeps its run, and the run's lock, when nothing could be learned of it: an executor that cannot look for its run, or a lookup that failed, no longer ends the run as `dispatch_failed` after 2 minutes. Neither does a dispatch the provider accepted without naming its run, however many lookups find none: it was started. The server retries the write that records such an acceptance, as it does other accepted runs. A found run is not recorded over a write made while it was looked for, and starts at its dispatch's time. Past the first 2 minutes the lookups thin out to one every 5 minutes, at once where another try would not help. A `fire_and_forget` run that a lookup finds is recorded as `succeeded`, as its acceptance would have been. Credentials are hidden in what is kept of a failed lookup, and a claim records on its `dispatch_attempt` event what a later lookup needs.
