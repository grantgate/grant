---
'@grantgate/connector-google-chat': patch
'@grantgate/connector-sdk': patch
'@grantgate/server': patch
---

Testing a Google Chat connection now also says whether the audience of Chat's requests is as Google sends it,
which spaces the app is in, and whether the app is in each space, and each webhook secret holds a webhook,
that the channels of the published configurations send to, with the channels that use it. A connector's `test`
is given those channels. The fake Google Chat of `connector-sdk/testing` lists the app's spaces.
