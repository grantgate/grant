---
'@grantgate/words': minor
'@grantgate/connector-sdk': minor
'@grantgate/connector-github': minor
'@grantgate/connector-google-chat': minor
'@grantgate/connector-http': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

A connection's test carries `words` for what each check says, and keeps them with the connection's status
(`statusWords`), so the connection pages say them in Thai. `checkFailure` of the connector SDK
now answers `{ message, words }`. No code or English message changed.
