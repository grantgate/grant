---
'@grantgate/core': patch
'@grantgate/db': patch
---

A `ChangeFeed` port says what changed once it is committed. The stores now answer which runs a write ended by
itself: `expireDueApprovals` answers their ids instead of their number, and `createRun`, `publish` and
`updateRelease` carry them as `expired`.
