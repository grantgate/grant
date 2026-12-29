---

title: When
summary: The condition of a rule, built from rows or written in CEL.
related: [rule.appliesTo, rule.then]
---

It reads the release, the project, the environment and the time `now`. It cannot read who is looking, what they typed into the action, or what was deployed before.

```
release.version.patch == 0
has(release.fields.route) && release.fields.route == 'public'
environment.protected
release.tag.startsWith('hotfix-')
```

A condition that cannot be answered, for example because the release has no such field, counts against the button: what the rule warns about, holds back or asks approval for still is, and what it would hide is shown and held back. It recommends nothing.

Changes and authors are unknown where the announcement sent none, so test for `release.changes != null` first. Only the newest 250 changes are read, so the example also takes a release whose list was cut.

**Example:** releases that carry a database migration:

```
release.changes != null && (release.changes.exists(c, c.message.contains('migration')) || release.changesTruncated)
```
