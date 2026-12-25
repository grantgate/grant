---
'@grantgate/server': minor
---

A run that a person finishes is read over the API with its checklist: the words it was started with, who
ticked what, and what the person reading may tick or finish now. `GET /api/v1/runs/{runId}/events` gives a
run's latest events, or with `after` those that follow one.
