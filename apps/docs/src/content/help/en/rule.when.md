---

title: When
summary: The condition of a rule, built from rows or written in CEL.
related: [rule.appliesTo, rule.then]
---

It reads the release, the project, the environment and the time `now`, and where the release is deployed. It cannot read who is looking or what they typed into the action.

```
release.version.patch == 0
has(release.fields.route) && release.fields.route == 'public'
environment.protected
release.tag.startsWith('hotfix-')
```

A condition that cannot be answered, for example because the release has no such field, counts against the button: what the rule warns about, holds back or asks approval for still is, and what it would hide is shown and held back. It recommends nothing.

Changes and authors are unknown where the announcement sent none, so test for `release.changes != null` first. Only the newest 250 changes are read, so the example also takes a release whose list was cut.

`release.deployments.staging.status` is what the release has come to in Staging, and `release.succeededEnvironments` lists where it has succeeded. A run of an action that does not [deploy to its environments](action.availability) does not count, nor does a run of an earlier build. After a failed run of one action, the success of another does not clear it: run the failed one again.

To keep Production until Staging has succeeded, start a new rule from **Not yet successful in Staging**, and hold the button back. It holds back the actions it names: add to it a deploying action you make later.

**Example:** releases that carry a database migration:

```
release.changes != null && (release.changes.exists(c, c.message.contains('migration')) || release.changesTruncated)
```
