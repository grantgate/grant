---
'@grantgate/connector-sdk': patch
'@grantgate/core': patch
'@grantgate/server': patch
'@grantgate/web': patch
'@grantgate/words': patch
---

A connector can name what Grant wrote of a failure (`ConnectorError`'s `words`, with `said` from the SDK), so
that the page of a run says it in Thai. The advice the SDK gives for a refusal of the provider is named.
