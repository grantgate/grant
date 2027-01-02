---
'@grantgate/server': minor
---

Saving a draft now refuses a webhook URL, a token or anything else that may not be written as a channel's
target, with `422 config.target_refused`, where it is newly written: what the open draft or the published
revision already holds on that channel does not stop other edits. Replace a webhook whose URL was written
there, in the chat as well. What is published keeps running.
