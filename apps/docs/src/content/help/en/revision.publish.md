---

title: Publishing
summary: Turns the draft into the next revision, which new releases and runs use from then on.
related: [revision.approval, revision.draft]
---

Grant checks the draft first. **Errors** have to be fixed. **Warnings** do not stop you, but you tick that you have read them. A value the project set for itself that a protected environment would newly be sent is listed apart, with a tick of its own.

Once published, the revision is what Grant uses: releases announced after that are read by it, and new runs start from it.

A run keeps the revision it started with. But one that has not been sent yet is checked again, against what is published then. It is not sent if the settings of its action or the approvals of its environment were changed, or either was removed. A new label for the action does not count.

A change that can affect a protected environment does not go out at once: it [waits for someone else to approve](revision.approval), and whoever approves it confirms with a [passkey](access.passkeys).

Until a project has a published revision, releases announced to it are refused.

**Example:** publish a new Staging action and it works at once. Publish a change to Production's approvals and someone else approves it first.
