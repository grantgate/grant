---
'@grantgate/connector-http': minor
'@grantgate/connector-sdk': patch
'@grantgate/server': minor
---

Offer HTTP connections: a base URL and secrets under names the organization chooses, with a Test that asks the base URL for its headers without credentials. Changing the base URL needs every secret typed again (`sendsSecrets: ['*']`), so someone who can edit a connection but not read its secrets cannot have them sent elsewhere; a secret removed in the same change is not asked for.
