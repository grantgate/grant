---
'@grantgate/config-model': minor
'@grantgate/core': minor
'@grantgate/server': minor
---

An action can say that it deploys nothing (`deploys: false`, "Deploys to its environments" in the editor):
runs of an action that only tests or notifies do not count as their release reaching an environment. An
action that says nothing of it deploys, and its document is left as it is written. Once an action is removed or renamed, its successes no longer count:
nothing tells whether it deployed anything.
