---

title: A newer release retires older ones
summary: When a newer release of this type is ready, older ready ones that were never deployed are marked superseded.
related: [releaseType.version.scheme, releaseType.lifecycle]
---

"Never deployed" means that no run of the release has succeeded. A release that was deployed stays as it is.

"Newer" goes by [version](releaseType.version.scheme), so a late fix of an older line does not retire the newer releases.

If the newer release then fails, or goes back to building, the ones it retired come back.

It is on unless you turn it off. Turn it off where old releases are meant to be deployed side by side with new ones.

**Example:** `v1.4.0` is ready and nobody has deployed it. When `v1.4.1` becomes ready, `v1.4.0` is superseded. If `v1.4.1` then fails, `v1.4.0` is ready again.
