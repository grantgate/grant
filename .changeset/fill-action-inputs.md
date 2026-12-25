---
'@grantgate/server': minor
---

The confirm page of a chat link has fields for the action's inputs: text, textarea, number, boolean, select,
multiselect and datetime, starting at the configured defaults. What the server refuses is said beside the
field. An input of another type, or with choices loaded from elsewhere, cannot be filled in: Grant cannot yet
run an action that shows one, required or not, and the page says so instead of offering to run it. A default
written as an expression, or on a field with a condition, is not filled in.
