---
'@grantgate/config-model': minor
'@grantgate/core': minor
'@grantgate/server': minor
---

Rules, conditions and templates can read where a release is deployed: `release.deployments.<environment>`
(`status`, `runNumber`, `finishedAt`) and `release.succeededEnvironments` now hold what the release's runs
say, so a project can write "staging before production". A rule that already read them was held closed, as
Grant did not record them: from now on it is judged.
