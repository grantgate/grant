---

title: What a release carries
summary: Values a release has besides its tag, version and commit, such as an image or a ticket.
related: [releaseType.lifecycle, releaseType.detection.sources]
---

Each field has a key, a type and a label. Its value comes with the announcement, from the path under "Comes from", or else from its default.

A value of the wrong type refuses the announcement: a link has to begin with `https://`, a number has to be a number, an image reference has to name a tag or a digest.

A **required** field without a value also refuses it, unless the type waits for [its fields](releaseType.lifecycle) or the announcement says the build is still running or has failed.

Conditions, templates and cards read a field as `release.fields.<key>`. "Show on cards" and "Show as a column" decide where people see it.

**Example:** a field `image`, of the type image reference:

```
grant release announce --tag v1.4.2 --field image=registry.example.com/web:1.4.2
```
