---
'@grantgate/server': patch
---

Poll scheduled maintenance once a second so a poll just before an approval sweep is due does not delay it for another full interval. Measure task intervals with a monotonic clock so wall-clock corrections do not trigger duplicate maintenance runs.
