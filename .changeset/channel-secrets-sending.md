---
'@grantgate/connector-sdk': minor
'@grantgate/connector-google-chat': patch
'@grantgate/db': patch
'@grantgate/words': patch
'@grantgate/server': patch
---

A webhook channel's card goes to the address its project keeps of its own under the channel's name, where it
keeps one, and to the connection's otherwise. Only that name is asked of the project. A test of the connection
judges such a channel by the project's value, and a channel that asks to slow down no longer holds another
project's.

Connectors say with `notifier.webhookSecret` that their channels read an address under a name, and what an
address is. A connection's channels as the store lists them say which project each is of.
