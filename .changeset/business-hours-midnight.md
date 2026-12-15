---
'@grantgate/config-model': patch
---

Allow `24:00` as the exclusive end of a business-hours interval, so a schedule can cover the last minute of the day. Start times still use `00:00` through `23:59`, and intervals cannot cross into the next day.
