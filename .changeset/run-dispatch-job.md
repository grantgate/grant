---
'@grantgate/core': minor
---

Allow dispatch callers to require the run version used for preflight and to supply a lower attempt limit. Skip attempts outside the budget without contacting the provider, and close a refused dispatch on its last eligible attempt instead of asking the queue to retry it. This does not enable dispatch on the running server.
