---

title: From arrival to retirement
summary: When a release is ready, what a newer one does to it, and what announcing the same tag again does.
related: [releaseType.lifecycle.supersede, releaseType.lifecycle.reannounce, releaseType.fields]
---

A release is **building**, **ready** or **failed** as its pipeline says. Actions are offered for ready releases unless an action names other statuses.

- **When it is ready.** As soon as it is announced (the usual one), or only once every required field has a value. Until then it stays building, and a later announcement can send what is missing.
- [A newer release retires older ones](releaseType.lifecycle.supersede).
- [The same tag announced again](releaseType.lifecycle.reannounce) updates the release or is refused.

**Example:** a pipeline announces `v1.4.2` with `--status building` when it starts, and again without it once the image is pushed. The release is ready then.
