---
'@grantgate/core': patch
'@grantgate/server': patch
---

Publishing now checks the names that conditions read: `visibleWhen` of an action or an input, and the `when` of
a rule or a route. A condition that no evaluation can succeed, such as one reading a misspelt release field, is
refused. One that may fail for some releases is a warning that says how to guard the name. A rule that reads a
fact Grant does not record yet is a warning that says what the rule will do. Importing and exporting only warn.
