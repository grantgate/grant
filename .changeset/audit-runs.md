---
'@grantgate/server': minor
---

Record what people do to runs and releases in the audit log: starting a run (and sending one past a warning),
approving, rejecting, cancelling and finishing a run by hand, and announcing a release or announcing it
again, whether from the dashboard, a chat link or a CI token. Each event names the run or release, its
action, environment, run number, release tag and the reason where one was given. A repeated press records
once.
