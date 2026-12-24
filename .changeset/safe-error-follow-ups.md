---
'@grantgate/core': patch
'@grantgate/connector-sdk': patch
'@grantgate/connector-github': patch
'@grantgate/connector-google-chat': patch
---

Failures are said more accurately. A GitHub answer that lacks what Grant needs is refused instead of used (an accepted dispatch that names no run is still looked for), a read or a token request that got an unreadable answer may be retried, one unreadable entry no longer hides a run, and a refused installation token is said as such instead of asking for new credentials. A header with a control character is refused before anything is sent, and the refusal no longer carries the platform's error, which quotes the value. An unexpected failure while looking for a run records its class. A service account key that cannot be read is always reported.
