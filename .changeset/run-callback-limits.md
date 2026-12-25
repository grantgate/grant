---
'@grantgate/server': patch
'@grantgate/core': patch
'@grantgate/auth': patch
'@grantgate/sdk': patch
'@grantgate/cli': patch
---

The run callbacks are rate limited: 60 results and 60 events a minute for one run, and 60 refused tokens a
minute from one address, past which a refusal is answered `429` with `Retry-After` and the code
`auth.too_many_refusals`. Each server process counts by itself. A good token is taken however many bad ones
came from its address, and a token with a wrong shape or checksum is refused before anything is read. `grant
run finish` and `grant run event` send again after a `429`, waiting as long as it asks up to a minute, except
where their token was refused.
