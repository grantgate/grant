---
'@grantgate/config-model': patch
'@grantgate/core': patch
'@grantgate/web': patch
---

The Variables page warns where a value looks like a token or a private key, by the shapes Grant hides in what
a workflow reports, or like a Google Chat, Slack, Discord or Teams webhook address that holds its own key. The
first of these checks now lives in `@grantgate/config-model`; `@grantgate/core` still exports it.
