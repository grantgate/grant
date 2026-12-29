---

title: How releases arrive
summary: Whether CI tells Grant about a release, people create it by hand, or both.
related: [releaseType.matching.tagPattern, releaseType.fields]
---

- **CI announces them.** A step of your pipeline calls Grant, with a token of this project, once the build has something to release.
- **People make them by hand** on the Releases page. Use it for what no pipeline builds. Deployers, builders and project admins can, and owners and admins of the organization. Approvers and viewers cannot.

Grant does not yet watch a repository for tags, releases or CI runs by itself. With neither way ticked, the type takes nothing.

**Example:** the last step of a tag build announces the release:

```
grant release announce --tag v1.4.2 --commit 3f9c2d1
```
