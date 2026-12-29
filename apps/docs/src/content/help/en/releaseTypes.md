---

title: Release types
summary: A release type says which tags are releases of this project, how they arrive and what each one carries.
related: [releaseType.matching.tagPattern, releaseType.detection.sources, releaseType.version.scheme, releaseType.fields, releaseType.lifecycle]
---

Grant takes a tag as a release only where a release type takes it. Actions are offered by release type, and rules and cards can be for some types only.

A project may have several, such as normal releases and hotfixes. Keep their [tag patterns](releaseType.matching.tagPattern) apart: a tag that two types take is refused when CI announces it.

For each type you say how releases [arrive](releaseType.detection.sources), how the [version](releaseType.version.scheme) is read, what a release [carries](releaseType.fields) and [what happens to it](releaseType.lifecycle) afterwards.

**Example:** a type "Production" for tags `v*.*.*` and a type "Hotfix" for tags `hotfix-*.*.*`. `v1.4.2` is a production release and `hotfix-1.4.3` is a hotfix.
