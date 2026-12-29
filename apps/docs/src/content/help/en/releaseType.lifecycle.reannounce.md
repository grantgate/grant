---

title: The same tag announced again
summary: Whether another build under a tag that Grant already has updates the release or is refused.
related: [releaseType.lifecycle, releaseType.lifecycle.supersede]
---

Announcing the same build again makes no new revision, and a new link or status is taken as it is.

Another commit is another build. So are other fields, authors or changes once the release is no longer building, so a re-run of CI should leave `--author` and `--change` out:

- **Update the release** (the usual one) keeps the tag and makes a new revision. Runs of it that had not started expire, so that nobody approves one build and deploys another.
- **Refuse a different build** keeps what was announced first. A new build then needs a new tag.

Refuse where a tag must always mean the same build.

**Example:** `v1.4.2` is waiting for an approval. CI announces `v1.4.2` again from another commit. With "Update", the waiting run expires and has to be asked again.
