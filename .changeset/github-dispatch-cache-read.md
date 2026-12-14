---
'@grantgate/connector-github': patch
---

Classify a failure reading the GitHub dispatch compatibility cache as a retryable failure before the workflow dispatch was sent. Report an actionable cache diagnostic without including the underlying error text.
