---
'@grantgate/card-model': patch
'@grantgate/core': patch
'@grantgate/server': patch
---

Core works out the buttons of a release's card: one for each action in each environment it can be run in,
judged as starting a run judges it, the recommended ones first. No card has a button yet. Publishing now warns
of a card button that names no environment for an action of several, as such a button is left off its card
(CARD-110).
