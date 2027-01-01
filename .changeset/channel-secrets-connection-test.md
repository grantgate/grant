---
'@grantgate/connector-sdk': minor
'@grantgate/connector-google-chat': patch
'@grantgate/words': patch
'@grantgate/server': patch
---

A test of a chat connection: a webhook URL that one project keeps and that is wrong or cannot be read is a warning, no longer an error of the shared connection. Reading what projects keep is part of the test's time and stops with it; channels not read in time are told, not judged. "Channels after the first N were not read" counts the channels judged by a project's value too (`ConnectionUses.read`).
