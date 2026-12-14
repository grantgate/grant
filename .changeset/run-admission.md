---
'@grantgate/config-model': minor
'@grantgate/core': minor
'@grantgate/db': minor
'@grantgate/server': minor
---

Add `POST /api/v1/runs` for signed-in organization members who can run the selected project's action. The endpoint requires the viewed release revision and published configuration ID, then checks action rules, authorization, confirmation, and supported form inputs. A UUID idempotency key lets the same actor safely retry a request. Admission rechecks organization membership and live project roles at the write, and stores the revision snapshot and initial event together with the lock and, for queued runs, a dispatch job. An approval-gated run holds its lock without a dispatch job until its deadline; admission, matching replays and the background sweep expire overdue requests and record the status change. Publishing changes to the action also closes its pending requests and releases their locks. Run requests are rate limited per signed-in user. Dispatch workers and approval routes are not enabled by this change; admission refuses environment calendar policies and input types that the server cannot yet validate.
