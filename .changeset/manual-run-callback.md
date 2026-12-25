---
"@grantgate/core": patch
"@grantgate/db": patch
"@grantgate/server": patch
"@grantgate/cli": patch
---

A `finish` report on a run of result mode `manual` no longer ends it: a person says how such a run went. The
report is noted on the run, and `grant run finish` says so without failing its step. A report on a run that
Grant could not tell had started also moves it to running. Approving, rejecting or cancelling such a run while
it is running now says who can finish it.
