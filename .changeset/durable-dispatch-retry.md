---
'@grantgate/core': minor
---

Record the earliest retry time on the run when releasing a dispatch claim for retry. A redelivered job that arrives early returns a `waiting` outcome without issuing a token or calling the provider. Reject retry delays that cannot be represented safely. Production dispatch remains disabled.
