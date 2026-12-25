---
'@grantgate/core': patch
'@grantgate/server': patch
---

Publishing now checks the names that a run's templates read, in `mapping`, executor settings and a checklist's words. A template that reads a name no run of the action can have (a misspelt input, release field or variable, a fact Grant does not record, `run.startedAt`) is refused, unless a `default` stands in: that is a warning for a name nothing has, and accepted for a value that is only never known. A name that only some releases or runs have is a warning. Importing and exporting only warn.
