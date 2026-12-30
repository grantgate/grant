---

title: Where the button is offered
summary: Which releases show the button, and which environments it runs in.
related: [action.availability.visibleWhen, actions, environments]
---

A release shows the button when all of these hold:

- its **release type** is one of those ticked;
- its **status** is one of those ticked, which is ready unless you say otherwise;
- the [condition](action.availability.visibleWhen), where one is written, is true.

A rule can still hide it.

The **environments** are where it can run: each run is for one of them, and what the [environment](environments) asks applies to it. With none ticked, a run is for no environment.

**Deploys to its environments** says that a successful run means the release has reached that environment. Untick it for an action that only tests or notifies: its runs do not count. Once an action is removed or renamed, Grant cannot tell whether it deployed anything, so its successes no longer count.

**Example:** releases of the type Production that are ready, run in Staging or Production.
