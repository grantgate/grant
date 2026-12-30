---

title: Revision history
summary: Every published revision is kept, with its document, to read.
related: [revision.publish, revision.draft]
---

Each publish makes a new revision with the next number. Open one to read the configuration as it was then. Opening one needs the right to configure the project.

This page has no button to bring an old revision back. To undo a change, open the earlier revision, copy what you need into the draft on the project’s **Configuration** page, and publish that. It is checked like any other change, and may need approval. The API can also open an old revision as the draft (`restore-draft`).

A run records the revision it started from, so changing the configuration later does not change what that run was.

**Example:** releases stopped being recognised after revision 8. Open revision 7, compare its tag pattern, and put the old pattern back.
