---
'@grantgate/server': patch
---

A message to the Google Chat app, or adding it to a space, is now answered privately with what is ready to
release in the projects that post to that space (in a direct message with the app, in every project). Owners
and admins are also told of connections with a failing check. Releases are shown only to members of the
organization, known by the email in the token Google signs for a Workspace add-on, whose audience is set on
the connection, and only where Google is the authority for the address; anyone else, and everyone in a plain
Chat app, is pointed to Grant.
