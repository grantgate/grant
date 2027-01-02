---
'@grantgate/config-model': patch
'@grantgate/connector-google-chat': patch
'@grantgate/words': patch
'@grantgate/server': patch
---

A Google Chat channel that posts through a webhook is no longer told to write a space as its target in place
of a URL: it takes only the name of a secret. The server log of a test card the chat refused as invalid no
longer advises the Card Designer.
