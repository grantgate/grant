---
'@grantgate/expression': patch
'@grantgate/core': patch
'@grantgate/server': patch
---

Where the `visibleWhen` of an action could not be evaluated, or did not give true or false, the refusal of a run
now says that the condition is broken and that a project builder has to correct it. It no longer asks to refresh
the release or to choose another action, which would change nothing. Where a value of the release is over a size
limit, the refusal, the dry run and the check before a run is sent say that instead and name the value: no
condition is at fault. Codes and statuses are the same.
