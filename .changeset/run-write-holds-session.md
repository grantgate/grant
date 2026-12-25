---
'@grantgate/db': patch
'@grantgate/server': patch
---

`POST /api/v1/runs` now saves a run only while the session it checked is still live. A sign-out, an admin revocation, an organization switch or a removed membership while the request is in flight creates no run and answers `409 auth.session_changed`, and a run that needed step-up is refused once its passkey confirmation is no longer fresh. A run write with session evidence now expires the overdue approvals in its way, judged by the database clock, instead of leaving them to the background sweep. On PostgreSQL the write no longer waits long for another writer: a busy write is tried three times, then answers `503 run.access_unavailable`, and the same request can be sent again with the same idempotency key. When the database's clock is behind the server's and has not reached the start of a new sign-in, starting, approving and rejecting a run answer a retryable `503 auth.clock_skew` that asks for the clocks to be synchronised.
