---
'@grantgate/server': minor
---

`GET /api/v1/projects/{project}/config/guardrails` says what every configuration is held to: the fewest
approvals on a protected environment, whether self-approval may be allowed there, and whether publishing a
change that can affect one waits for another person.
