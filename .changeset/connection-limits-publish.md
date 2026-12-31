---
'@grantgate/config-model': patch
'@grantgate/core': patch
'@grantgate/db': patch
'@grantgate/server': patch
'@grantgate/web': patch
---

Publishing checks who may use each connection a configuration names: it refuses a new use by a project that
may not (CFG-215), or by an action with no protected environment of a connection that sends only to those
(CFG-216), and only warns where the published configuration already does the same. An import binds no
connection that is limited to some projects.
