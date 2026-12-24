---
'@grantgate/core': patch
'@grantgate/db': patch
'@grantgate/server': patch
---

Fix the `after_failure` rerun policy: a run that was rejected, expired or cancelled, or whose dispatch failed, without ever being sent to a provider no longer hides an earlier success of the same release revision, action and environment. A dispatch that failed before anything was sent now clears the run's callback credential and deadlines also when the refusal carries a provider status, such as a refused installation token.
