---
"@grantgate/connector-manual": patch
"@grantgate/server": patch
---

The `{{ }}` templates in a checklist's instructions and item texts are rendered once, when its run starts, and
kept on the run. A template that reads a secret or a value the run does not have, or that leaves an item with
nothing to say, ends the run as `dispatch_template_failed`. An item text is at most 5000 characters.
