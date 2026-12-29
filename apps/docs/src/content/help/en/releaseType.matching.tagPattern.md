---

title: Which tags
summary: The pattern a tag has to match, from its first character to its last, to be a release of this type.
related: [releaseType.version.scheme, releaseType.matching.branches]
---

**With stars:** `*` stands for any text without a `/`, and `**` for any text.

**Regular expression:** for what stars cannot say, in RE2 syntax. It has to match the whole tag, so no `^` or `$` is needed.

A tag that two release types take is refused when CI announces it, unless the announcement names the type. Whoever creates a release by hand picks the type.

Unless the type reads no version, the tag also has to carry a [version](releaseType.version.scheme), and can be held to some [branches](releaseType.matching.branches). "Try tags" shows what the draft makes of a tag before you publish.

**Example:** `v*.*.*` takes `v1.4.2` and `v10.0.0`, and not `v1.4` or `release/v1.4.2`.
