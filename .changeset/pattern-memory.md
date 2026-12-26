---
'@grantgate/expression': minor
'@grantgate/server': patch
---

Compiled patterns are counted by the memory they take. A regex whose counted repetitions count as more than
100,000 steps is refused. A search from the start of a very long text takes longer. A regex past 256
characters or 1,000 written-out instructions is charged more, as is one that folds case over ranges past
ASCII. A refused regex says why, and `globToRe2` is exported.
