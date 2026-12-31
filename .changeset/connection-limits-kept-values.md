---
'@grantgate/server': patch
'@grantgate/web': patch
---

- A value a project keeps for a connection it may no longer use can be deleted, though the published
  configuration reads it.
- The settings form of a connection sees a secret that was removed and set again as someone else's change.
- The secrets page says that the name of who set a value is the one the account chose for itself, and shows who
  may manage access to the project the account's email address too.
