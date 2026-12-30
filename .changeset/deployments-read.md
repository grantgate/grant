---
'@grantgate/core': patch
'@grantgate/db': patch
---

Read which environments a release has reached from its runs: `deploymentsOf` and the store's
`listDeploymentRuns`. Only runs that were, or may have been, sent count. Nothing reads them yet.
