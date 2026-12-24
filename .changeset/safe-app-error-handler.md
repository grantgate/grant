---
'@grantgate/db': patch
'@grantgate/server': patch
---

When one of Grant's own routes fails without handling the error, answer a `500 internal` problem document with a `requestId`, also sent as `X-Request-Id`, instead of plain text. The log entry carries the same id with the method, route pattern, error class names and a database or connection error code, never the raw error. A 5xx `HTTPException` is logged the same way. Errors inside the sign-in endpoints under `/api/auth/` are not covered yet.
