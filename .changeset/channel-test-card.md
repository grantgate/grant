---
'@grantgate/server': minor
'@grantgate/config-model': minor
'@grantgate/words': patch
---

Whoever may configure a project can send a test card to one of its channels, to see that it gets cards before a
release does: `POST /api/v1/projects/{project}/channels/{channel}/test`, with a signed-in session (no API
tokens). It tries the channel as the open draft has it, or as published where there is no draft, and answers
`sent`, `failed` with why, or `unknown` where Grant cannot tell whether the card arrived. The card names the
project, the channel, who sent it and when, says nothing was released or run, and links to Grant. While the
project has a protected environment, the channel must post where the published configuration has it post, and
the card says of it what is published. A person sends at most 5 a minute, a channel is sent one at a time, and
a chat that asked to slow down is left alone by tests and cards alike. Each send is recorded in the audit log
as `channel.tested`, with where it went unless it failed: of a webhook channel the name of its secret, never
the address.
