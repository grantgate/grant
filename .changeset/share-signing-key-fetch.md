---
'@grantgate/db': minor
'@grantgate/connector-google-chat': patch
'@grantgate/server': patch
---

Requests that check the same connection at the same time share one fetch of Google's signing keys, instead of
fetching them once each, and a fetch that gets no answer is given up after 4 seconds and not repeated for half
a minute. The server drops cached values that have expired. The connection store can read a connection by its
id alone, for requests a chat platform sends.
