---
'@grantgate/db': patch
'@grantgate/server': patch
---

Add the first part of the dispatch preflight: before a queued run is sent, its stored settings are read again and checked against the published configuration and the live release. The run is refused when the project is gone or archived, the action or environment was removed or had its run or approval settings changed, or the release was rebuilt or no longer fits the action. No dispatch is turned on.
