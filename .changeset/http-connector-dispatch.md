---
'@grantgate/connector-http': minor
---

Add the `http.request` executor: one request to the connection's base URL with the mapped JSON or form body, the action's auth, `Idempotency-Key`, `X-Grant-Run-Id` and `X-Grant-Context`. It never follows a redirect, and only a request that certainly never left is marked for another attempt; anything the target may have received is not sent again. Errors name the host and HTTP status, never a secret or the answer's text. An accepted request whose answer lacks the run reference or a link stays accepted, under Grant's own run id.
