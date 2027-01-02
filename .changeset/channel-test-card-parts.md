---
'@grantgate/card-model': minor
'@grantgate/connector-sdk': minor
'@grantgate/connector-google-chat': patch
'@grantgate/server': patch
'@grantgate/words': patch
---

`testCard` builds the card that shows a channel gets cards: the project, the channel, who sent it and when,
with a link to Grant and no button. The Google Chat notifier's error for a message Chat took without naming it
now carries the HTTP status, so that it can be told from a send that may not have arrived.

A channel whose target is an address, such as a webhook URL written where the name of its secret belongs, is no
longer sent to: card jobs and the connection's test say what to do without quoting it. Before, the URL, with its
key and token, reached the job's error, the log and the test's result. Replace such a webhook in the chat.
