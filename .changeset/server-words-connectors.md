---
'@grantgate/connector-github': patch
'@grantgate/connector-sdk': patch
'@grantgate/core': patch
'@grantgate/server': patch
'@grantgate/web': patch
'@grantgate/words': patch
---

What the GitHub connector says of a run it could not start, find, read or cancel is said in Thai on the page
of the run. A connector can name what Grant wrote of a failure (`ConnectorError`'s `words`, with `said` from the SDK), so
that the page of a run says it in Thai. The advice the SDK gives for a refusal of the provider is named.
