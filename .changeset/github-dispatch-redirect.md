---
'@grantgate/connector-github': patch
'@grantgate/connector-sdk': patch
'@grantgate/core': patch
---

Do not follow redirects on GitHub workflow dispatch requests. Treat a redirect as uncertain rather than issuing a second request or interpreting a redirected destination's response as the result of dispatch.
