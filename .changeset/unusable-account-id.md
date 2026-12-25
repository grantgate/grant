---
'@grantgate/db': patch
'@grantgate/server': patch
---

An account whose id is not stored the way Grant writes ids (a lowercase UUID), as imported data on SQLite and
D1 may hold one, was answered `503 run.busy` every time it approved, rejected or cancelled a run or worked on
one, and `409 auth.session_changed` every time it started one. All of these now answer `409 run.unusable_id`,
which says to have the account corrected. Such an account is also no longer counted among the eligible
approvers, so a run that could not get enough approvals is refused before it takes its lock.
