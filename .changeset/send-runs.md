---
'@grantgate/server': minor
---

Grant now sends runs: to GitHub Actions, to an HTTP target or as a manual checklist. A run ends as its result
mode says: by what GitHub says of the workflow, by the report of the workflow or target, by a person, as a
checklist does, or, under `fire_and_forget`, as soon as it is accepted. One still open at its time limit ends
`timed_out`. An ended run frees its lock.

Before upgrading, cancel any queued run that must not go out: one that became due in the last 60 minutes is
sent when the new server starts, and an older one ends as `dispatch_expired` without being sent. A run
awaiting approval is sent once it is approved. The GitHub App needs the repository permission Actions: Read
and write, and `GRANT_BASE_URL` must be reachable from whatever reports back.

An old `all` or `web` replica answers a workflow’s report with 401, which is not sent again, while a new `all`
replica sends runs at once. So with several `GRANT_ROLE=all` replicas on one Postgres database, stop all the
old ones before the first new one starts; or split them into `web` and `worker` first, and upgrade `web`
first.
