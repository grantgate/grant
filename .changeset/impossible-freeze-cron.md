---
'@grantgate/config-model': patch
'@grantgate/server': patch
---

Reject recurring freeze schedules that cannot match any Gregorian date when publishing, such as a schedule for February 31. Legacy revisions remain readable and transferable with the existing import warning. Leap-day and weekday matching keep their existing semantics.
