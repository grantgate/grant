---
'@grantgate/core': patch
'@grantgate/server': minor
---

Validating and publishing now refuse a required `select` or `multiselect` input that lists no options (CFG-102),
where every run that showed it was refused. Where the input has a `visibleWhen`, or is optional, it is a warning.
A project published with one of the refused has to correct it in its next publish; until then it runs as it did.
Checking an import only warns.
