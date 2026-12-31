---
'@grantgate/server': patch
'@grantgate/db': patch
---

A project's secret stays protected while a run that is not sent yet reads it: such a run goes by the
configuration it was started with, so publishing a change does not let a builder set the value it will send.
