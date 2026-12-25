---
'@grantgate/db': minor
'@grantgate/server': patch
---

A job whose process stopped during its last attempt is no longer marked `dead` without a word: it says so in
`last_error` and is logged as an error. `claimJobs` takes an optional callback for the jobs it marked dead.
