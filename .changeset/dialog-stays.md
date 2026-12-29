---
'@grantgate/web': patch
---

A dialog that waits for the answer to what it sent can no longer be closed by pressing Escape again. Browsers
let a page refuse Escape only so often, so a further press closed it: on the Access page the refusal was then
never seen and "Add people" did nothing, and on the Members page and when leaving an organization the refusal
was lost. Such a dialog now holds Escape back, and one the browser closes all the same, as a phone's back
button can, opens again with what was typed.
