---
'@grantgate/web': patch
---

A button pressed while offline now fails at once. Before, the dashboard held the press and sent it by itself once
the network was back. Where the answer to a press that runs an action is lost, the form says that the run may
have started and offers to check, which sends exactly that press again.
