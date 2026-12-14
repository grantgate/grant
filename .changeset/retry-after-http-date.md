---
'@grantgate/connector-sdk': patch
'@grantgate/connector-github': patch
---

Require `Retry-After` to be a whole number of seconds or an HTTP-date. Invalid values such as `1.5` no longer turn into a zero delay through permissive date parsing. GitHub dispatch still classifies a 403 with this header as rate-limited and uses the fallback wait when the value is invalid.
