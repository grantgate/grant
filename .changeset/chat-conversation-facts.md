---
'@grantgate/connector-sdk': patch
'@grantgate/connector-google-chat': patch
'@grantgate/db': patch
---

A Google Chat message now says whether it is in the person's own conversation with the app (a direct message
between two people is not one), and the person's email whether Google is the authority for it (a gmail.com
address or one of a Workspace domain). Being added to a space by a mention or a command gives no event of its
own, as the message follows. A person whose token could not be checked, because Google's keys did not load,
is marked as such. The stores find a member by verified email and the projects with a channel to a
space.
