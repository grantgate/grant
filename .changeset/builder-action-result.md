---
'@grantgate/web': patch
'@grantgate/config-model': patch
'@grantgate/core': patch
---

An action's page sets its result: how the end of a run becomes known, offering what its executor can do, how
long it is waited for, the titles of the card of its end with what each says where left empty, and the note.
`LIMITS` holds how long a result's title and note may be once rendered.
`RESULT_NAMES` is what a result text can read, for `offeredNames` to offer. A card's title is one line even
where the action's own text or a value it reads has line breaks.
