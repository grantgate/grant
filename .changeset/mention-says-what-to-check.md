---
'@grantgate/server': patch
'@grantgate/connector-sdk': patch
'@grantgate/connector-google-chat': patch
---

Where a mention from a Google Chat add-on proves no one, the answer now says what an administrator can check,
such as the connection's “User token audiences”. The Google Chat connection has a documentation page. A
connector can give such a hint with `identityHint`.
