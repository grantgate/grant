---
'@grantgate/connector-github': minor
'@grantgate/connector-http': minor
'@grantgate/connector-sdk': minor
---

Offer each executor's settings check on its connector module (`validators`), for use without a connection. A GitHub `repo`, `workflow` or `ref` may be a template. An HTTP `path`, `headers` and credentials may be templates, while `method`, `contentType`, `auth.type`, `auth.name` and `success.statusCodes` are written as they are. The HTTP check also refuses a written `auth.secret` that refers to no secret, whatever the type, and any key of `auth` other than `type`, `secret`, `username` and `name`, and warns of an `Authorization` or `Cookie` header that refers to no secret; a run is not refused for these. A header name that HTTP does not allow is pointed to by its place, not quoted. `templatePieces` and `textAround` read a template as written.
