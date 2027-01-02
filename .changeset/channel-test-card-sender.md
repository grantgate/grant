---
'@grantgate/config-model': minor
'@grantgate/words': patch
'@grantgate/connector-google-chat': patch
---

The audit log names a test card sent to a channel, `channel.tested`, and Grant has sentences for what became
of one.

Google Chat: a redirected request is no longer followed. A post sent on to another page could answer as though
the card had been posted; it is now a send that may or may not have arrived. A refused webhook is named by the
secret that holds its address, such as `RELEASE_HOOK`, and no longer by the space cut out of the address: the
messages of card jobs change with it.
