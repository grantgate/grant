---
'@grantgate/words': patch
'@grantgate/server': patch
'@grantgate/web': patch
---

A value the project set for itself that a protected environment would newly be sent (`CFG-719`) is now
confirmed by itself: its own list and tick when publishing and approving, above the other warnings.

For API users: publishing or approving such a change takes `confirmProductionValues`, the code given with those
warnings; with `acknowledgeWarnings` alone it is refused with `422 config.unconfirmed_values`.
`acknowledgeWarnings` is asked for the other warnings only.

The warning names who set the value by the email address too, to who may manage access to the project, and as
the name the account chose for itself to everyone else.
