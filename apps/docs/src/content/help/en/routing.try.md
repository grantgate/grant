---

title: Try it
summary: See where the draft as it is now would send an event, before anything happens.
related: [routing, routing.when]
---

Pick an event, a release type and, for a run, an environment and an action. Grant judges the routes as it would if the event happened now, and posts nothing.

What you do not pick, such as the version of the release or who runs it, is not guessed. A route whose answer hangs on it is said to depend on it, and its channels may get the event.

It tries the draft, so publish before the real events follow it.

**Example:** pick "a run finished", "failed" and Production to check that "On call" hears of it.
