---
'@grantgate/connector-sdk': minor
'@grantgate/connector-github': minor
'@grantgate/connector-http': minor
---

An executor can say what a dispatch would send: `Executor.preview` answers the request with `••••` where a
secret or a credential goes. It reads no secret, asks the provider nothing and sends nothing.
`@grantgate/connector-sdk` also exports `checkUrl`, the checks of the guard on outgoing requests that need no
network.
