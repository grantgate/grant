---
'@grantgate/core': minor
---

Add a pure fixed-date freeze evaluator that uses configured offsets, includes the start, excludes the end, and reports when the latest active window expires on a millisecond clock. Invalid windows return unavailable. Config parsing, admission and dispatch are unchanged.
