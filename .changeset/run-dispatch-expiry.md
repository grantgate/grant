---
'@grantgate/core': patch
'@grantgate/server': patch
---

End a queued run that has not been sent within an hour of when it became due, or of the retry it was put off to, instead of sending it late: it is never sent, releases its lock, and can be asked for again. A provider that asks for a longer wait than that ends the run at once.
