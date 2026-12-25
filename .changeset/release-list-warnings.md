---
'@grantgate/core': minor
'@grantgate/expression': minor
'@grantgate/server': minor
---

Publishing warns of a rule or `visibleWhen` that could answer on what Grant was not given: a comparison of
`release.authors`, `release.changes` or `release.changesTruncated` with anything but null, or `has()` of one,
with no look for null; and, where `release.changesTruncated` is never asked, a look through `release.changes`
or their number compared so that the 250 a condition is given would answer otherwise than more. It also warns
of `release.changes != null && … || release.changesTruncated`, which fails for a release sent no changes.
