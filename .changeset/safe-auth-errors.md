---
'@grantgate/auth': patch
'@grantgate/server': patch
---

Sign-in no longer prints raw errors from `/api/auth/`, which can quote emails, session tokens and provider account ids. A failure that Better Auth does not handle now answers the same `500 internal` problem document as the rest of the API. A failure it answers itself, such as a callback redirect or a failed passkey verification or session revocation, keeps its answer, with no request id, and is only logged safely. Sign-in log entries carry a fixed text with error class names and codes; a refused code exchange names the provider, the HTTP status and a standard OAuth error code. Deliberate answers (refusals, redirects, rate limits) are unchanged.
