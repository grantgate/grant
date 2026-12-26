---
'@grantgate/expression': patch
'@grantgate/server': patch
---

The server no longer keeps, for as long as it runs, every function name written in a condition, the values that
a condition was last evaluated with, or conditions too long to be read. A pattern that has to be compiled again
is charged to the evaluation again.

A condition whose types double in length at each level, as maps that hold one another as key and as value do,
took gigabytes to check. A condition whose types take more than 262,144 characters to name is refused now.

The message that a condition must return a bool cuts a long type name short, as other messages do.
