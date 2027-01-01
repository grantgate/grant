---
'@grantgate/connector-google-chat': patch
'@grantgate/words': patch
'@grantgate/server': patch
---

Give advice that fits when Google Chat refuses the list of the spaces the app is in, which a connection's test
asks for. It no longer speaks of messages per second, of the shape of a space name or of a channel's space
name: a limit says to test again in a minute, and an invalid request or a list not found says that it does not
come from a channel’s settings, and what to check.
