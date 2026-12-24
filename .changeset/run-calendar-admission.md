---
'@grantgate/server': minor
---

Admit runs in environments with freeze windows, freeze dates or business hours when the calendar allows them, instead of refusing every one. `POST /api/v1/runs` judges the calendar at the database's time and saves the run only while that judgement holds. `visibleWhen`, rules and input conditions now read the real `environment.frozen`, `freezeReason` and `withinBusinessHours`. A freeze, or closed business hours that say `block` or `break_glass`, returns `423 run.freeze_active`; `require_approval` asks for at least one approval outside business hours; a calendar that cannot be evaluated returns `409 run.policy_unavailable`. `run.outside_window` is now a `503`, returned after three attempts.
