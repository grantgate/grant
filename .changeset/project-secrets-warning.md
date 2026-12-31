---
'@grantgate/core': patch
'@grantgate/server': patch
'@grantgate/web': patch
---

Checking and publishing a configuration now warn where an action reads a secret that neither the project nor
its connection keeps (CFG-208). A dry run counts a project's own values, and says of a name neither keeps that
a send would fail.
