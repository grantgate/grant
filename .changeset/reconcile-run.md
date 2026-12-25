---
'@grantgate/core': patch
---

Add `reconcileRun`: it ends a run past its time limit as `timed_out`, looks for the run of an uncertain dispatch, and follows a running run's status at its provider, each as one write bound to the version read; only where a run ran is still added to one that finished meanwhile. An uncertain dispatch past its time limit says that Grant does not know whether it was started, or, where the provider accepted it, that its run was not found. Nothing is turned on yet.
