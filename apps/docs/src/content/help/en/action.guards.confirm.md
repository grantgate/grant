---

title: Confirmation
summary: Whether a press is asked again before the run starts, and how hard it is to do by accident.
related: [environment.protected, action.basics, action.guards]
---

- **None**: the button opens the run's form, and its **Run** button starts it. This is what holds where nothing is chosen.
- **A dialog**: in the dashboard that form is the confirmation. A run asked for through the API also has to say that it is confirmed.
- **Typing the environment’s name**, or **Typing the release’s tag** where the run has no environment: the person types it and gives a reason.

Some runs ask for more than what is set here: a [protected](environment.protected) environment asks at least a dialog, a [danger](action.basics) button there asks for typing, and so does a rule that warns.

**Example:** **Typing the environment’s name** for "Roll back production", so that nobody rolls back by pressing the wrong button.
