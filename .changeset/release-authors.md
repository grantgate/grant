---
'@grantgate/card-model': patch
'@grantgate/cli': minor
'@grantgate/core': minor
'@grantgate/db': patch
'@grantgate/sdk': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

A release keeps who wrote it. The announce API and `grant release announce --author <name>[=<commits>]` take
`authors`, the older release route keeps the ones it was already sent, and release cards, the release page and
conditions (`release.authors`) show them. No email address is kept.

In a rule and in a `visibleWhen`, `release.authors` is null for a release that was told none. What takes it
then fails and a rule applies, while `==`, `!=` and `has()` answer: write `release.authors == null || …`, or
`release.authors != null && …`. Of the authors, the 100 with the most commits are kept.

What changes for callers:

- The announce API refuses `authors` that is not a list of `{ name, login, commits }`.
- For a release already built, a different list for the same commit is a new build, as another field value is,
  on a release type that takes re-announcements: runs that have not started expire. This reaches pipelines of
  the older release route, whose lists were not kept before. The first list a release is told, or told after
  `[]` cleared it, is added in place.
- `grant release announce --set authors…` is refused: use `--author`.
