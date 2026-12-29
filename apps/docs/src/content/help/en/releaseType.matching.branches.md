---

title: Branches
summary: Take a release of this type only from a build of one of these branches.
related: [releaseType.matching.tagPattern, releaseType.detection.sources]
---

Write one branch a line, by its name. `*` and `**` work as in a [tag pattern](releaseType.matching.tagPattern).

The branch is checked only when the announcement says which branch the build is from. An announcement that names none is not held back by this box, so have your pipeline pass `--ref refs/heads/<branch>` if the branch matters.

Empty takes any branch.

**Example:** with `main` and `release/*`, a build announced with `--ref refs/heads/release/2.1` is taken, and one from `refs/heads/try-something` is refused.
