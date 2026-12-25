---
'@grantgate/server': minor
---

`POST /internal/release` takes `release-ready` from pipelines that send the older release bot's payload. It
is off unless `GRANT_LEGACY_SHIM_ORG` names an organization.
