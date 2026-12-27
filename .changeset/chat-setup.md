---
'@grantgate/server': patch
'@grantgate/web': patch
'@grantgate/connector-sdk': patch
'@grantgate/connector-google-chat': patch
---

A connection's page shows the endpoint URL to give the service, with a button to copy it, for a connector that
receives events such as Google Chat; before, it had to be put together from the page's address. The API's
connections carry it as `hookUrl`, made from `GRANT_BASE_URL`, and null for a connector that takes no events.
The Google Chat page of the docs says what to do when Google Cloud refuses to create a service account key.
