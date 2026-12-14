---
'@grantgate/core': minor
---

Add pure evaluators for action availability and ordered project rules. They check the release and environment, evaluate CEL in the action and rule contexts, and combine recommendations, visibility restrictions and approval requirements. Failed rule conditions retain restrictive outcomes, turn `hide` into `disable` and never recommend an action. This does not expose a run-start endpoint or dispatch actions.
