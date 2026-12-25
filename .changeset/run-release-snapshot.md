---
'@grantgate/core': patch
'@grantgate/db': patch
'@grantgate/server': patch
---

A run keeps what a card shows of its release as it was admitted: the commit, the branch, the release notes
and build links, who wrote it, its newest changes and how many there were, and the fields its release type
shows on cards, never one it hides, and no link or value with a credential. A later build overwrites the
release, and the run's card can still say what was run. Runs made before this have none. Nothing posts run
cards yet.
