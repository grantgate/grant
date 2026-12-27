---
'@grantgate/db': minor
'@grantgate/server': minor
---

The answer of a draft now says who saved it last and when (`savedBy`, `savedAt`), and, while it waits for
approval, who submitted it and when (`submittedBy`, `submittedAt`). People are `{ id, name }`, never an
e-mail address. `editors` now lists them in the order of their last write, not of their first.

`savedAt` and `savedBy` are null while a draft waits for approval, and after it is sent back or withdrawn
until it is saved again. Who wrote last was not kept before this change, so for a draft last written then, or
by a server not yet upgraded during a rolling upgrade, `submittedBy` is null, and `savedBy` is null unless
the draft is still as it was opened. A draft withdrawn that way shows the time it was withdrawn as `savedAt`.
There is no migration.
