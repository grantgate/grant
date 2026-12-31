---
'@grantgate/server': patch
'@grantgate/web': patch
---

A run is not sent through a connection that its project may not use, or that sends only to protected
environments while the run is for none. A dry run says so beforehand, and the setup checklist says where a
project may not use a connection it names.
