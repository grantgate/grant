---
'@grantgate/core': patch
'@grantgate/server': patch
---

`PATCH /api/v1/projects/{project}` archives and restores a project. An archived project starts nothing new:
announcements, run starts and approvals are refused with `project.archived`, its cards offer nothing to run
and chat answers for it stop. What was already sent still ends, its checklist can still be ticked, and a
waiting run can be rejected or cancelled. Restoring draws again the cards edited in place that were written
while it was archived; cards posted as replies or new messages are left as they are.
