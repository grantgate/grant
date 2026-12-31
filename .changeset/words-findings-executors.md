---
'@grantgate/connector-sdk': minor
'@grantgate/connector-http': minor
'@grantgate/connector-github': minor
'@grantgate/connector-manual': minor
'@grantgate/core': minor
'@grantgate/words': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

What the connectors and the server say of an action's executor settings is named too, so the dashboard says it
in Thai. `ValidationIssue.words` is new and optional, and a connector of your own without it is shown in English
as before. A run that is refused for the same settings or input names now keeps those names with its error, so
its page says them in Thai as well. No code, severity, path or English message changed.
