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

**Example:** releases of the type Production that are ready, run in Staging or Production.
