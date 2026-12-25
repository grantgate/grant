---
'@grantgate/db': patch
'@grantgate/server': patch
---

Runs are now shown on chat cards: a run that waits for approval has a card of its own, and the start and end
of a sent run are shown on its release's card, the newest news first. Nothing from before the first start of
this version is posted, so a run that already waits for approval then gets no card until something new happens
to it.
