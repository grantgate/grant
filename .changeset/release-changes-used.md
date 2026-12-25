---
'@grantgate/core': minor
'@grantgate/card-model': minor
'@grantgate/expression': minor
'@grantgate/server': minor
---

Conditions and templates read `release.changes` (the newest 250), `release.changesTruncated` and
`release.buildUrl`, and a release card lists its changes and links to its build log. A release event carries
no change list, and publishing says so to a route that reads one. A change with no SHA is shown by its message
alone.

In a rule and in a `visibleWhen`, `release.changes` and `release.changesTruncated` are null for a release that
was told no changes. What takes one then fails and a rule applies, while `==`, `!=` and `has()` answer: write
`release.changes == null || …` for a condition that is to hold there, or `release.changes != null && …` for
one that is not. Publishing warns of one that would fail without a guard.
