---
'@grantgate/config-model': minor
'@grantgate/db': minor
'@grantgate/server': patch
---

Add the database columns and table that run cards, a release's list of changes, deploy results without a run and passkey step-up will use, and the release event type `external_result`. The server migrates when it starts. On Postgres the migration locks `run`, `release`, `release_event`, `card_message` and `auth_session` until it has finished, so signed-in requests wait meanwhile; it rewrites every run and reads every release event, so upgrade a large installation at a quiet time. Nothing uses the new columns yet.
