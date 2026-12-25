---
'@grantgate/connector-sdk': minor
'@grantgate/connector-google-chat': minor
'@grantgate/connector-github': patch
'@grantgate/card-model': minor
---

The SDK's inbound contract changes: `InboundRequest.rawBody` is replaced by `body()`, which reads the bytes
when first asked for. A connector of your own that reads `rawBody` calls `await request.body()` instead, after
whatever it can check from the headers. The Google Chat connector asks for the body only once the request's
token has passed, and the GitHub connector only when there is a signature to check it against. A button
payload may carry `releaseRevision`, the release's revision its card showed, and the Google Chat connector
reads it.
