---
'@grantgate/core': patch
'@grantgate/server': minor
---

Validating and publishing now refuse what this version cannot run (CFG-506), where it was taken before, to be
refused at every press: an action whose executor the server cannot run, an input of type `release`,
`environment`, `user` or `secret`, options loaded from a URL (`options.remote`), and a list of who may run or
approve an action that names only teams. Where some runs can still work it is a warning: of such an input with
a `visibleWhen`, and of approvers where an approval is not always asked for. A project published with one of
the refused has to correct it in its next publish; until then it runs as it did. Checking an import only warns,
and the draft it makes is to be corrected.
