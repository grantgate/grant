---
'@grantgate/core': patch
'@grantgate/connector-github': patch
'@grantgate/connector-http': patch
'@grantgate/server': patch
---

Whatever leaves a run held after its send, a server's error, a redirect or a time-out as much as a `4xx`, is
told of in its history: an `error` event with what the connector said, where it said anything, what to check,
that the run is to be cancelled if nothing started, and `providerStatus` where there was an answer. A
connector's refusal with no status to show for it no longer ends a run as never sent.
