---
'@grantgate/core': minor
'@grantgate/config-model': minor
---

Evaluate recurring freeze windows in any time zone from the latest matching cron start. A wall time the zone skips starts when the clock jumps past it, and one it repeats starts at each of its instants. Replaces the UTC-only evaluator. Run admission and dispatch behavior are unchanged.
