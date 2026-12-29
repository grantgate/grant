---

title: Version
summary: How Grant reads a version out of the tag, to order releases and to let rules compare them.
related: [releaseType.matching.tagPattern, releaseType.lifecycle.supersede]
---

- **SemVer** finds a version such as `1.4.2` or `2.0.0-rc.1` wherever it stands in the tag.
- **CalVer** reads a date and a number in the format you give.
- **Your own expression** picks the parts with named groups of a regular expression: `major` or `value` at least.
- **No version** takes the tag as it is. Releases are then ordered by when they arrived, and rules have no numbers to compare.

SemVer is used unless you choose another. A tag whose version cannot be read is refused. The order decides which release is the newer one, and so which ones it [supersedes](releaseType.lifecycle.supersede).

**Example:** with SemVer, `web-v1.4.2` is version 1.4.2. A rule can then ask `release.version.major >= 2`.
