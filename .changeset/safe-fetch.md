---
'@grantgate/connector-sdk': minor
---

Add SafeFetch, the SSRF-safe client every connector request goes through: https only, no userinfo, allowed ports, a per-connection host allowlist and `GRANT_EGRESS_ALLOW_PRIVATE`; every resolved address checked against private, reserved and metadata ranges (embedded IPv4 included); the Node transport pins the connection to the checked address; manual redirects (at most 3, each re-checked, no https to http, credentials dropped across origins); connect, header and total timeouts; and a response size cap. `@grantgate/connector-sdk/node` holds the Node transport; Workers use the platform fetch.
