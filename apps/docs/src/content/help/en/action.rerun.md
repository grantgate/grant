---

title: Running it again
summary: Whether the action can be run once more for a release it has already been run for.
related: [action.lock]
---

It is judged for each release in each environment. A run that ended without being sent does not count.

- **Only after a failure** (the usual one): not while one is under way, nor once the last one succeeded.
- **Never after a success**: not once any run of this action has succeeded for the release there.
- **Any number of times**: whatever came of the runs before.

A release announced again with changes is judged afresh.

**Example:** "Deploy" only after a failure, "Restart" any number of times.
