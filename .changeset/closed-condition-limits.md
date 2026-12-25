---
'@grantgate/expression': patch
'@grantgate/core': patch
'@grantgate/server': patch
---

Conditions close some ways past what they may do.

- A method call named `bind` was expanded by the CEL library whatever it was called on, so that a condition
  could double a list at each level for almost no cost. It is refused now, as are `.or()` and `.orValue()`,
  which the library expanded the same way. A published expression that uses one fails when it is evaluated.
- A condition may call only the functions and methods there are now, by a list: a name that is not on it is
  refused, with the nearest name suggested.
- `pathsChanged()` inside `exists()` or `all()` over a variable named `release` read that variable instead of
  the release, so the condition could answer whatever it was built to answer. It reads the release's changed
  paths now.
- A variable named `constructor` or `toString` in `all()` or `exists()` switched the cost limit off.
- A list reached through a variable, as in `[release].all(r, r.changedPaths.all(…))`, was counted as shorter
  than it may be. It is counted as the longest it may be now, so a published expression that this puts over
  the cost limit fails when it is evaluated.
- A condition could read the inside of a time or a duration: `has(release.createdAt.getTime)` was true, and
  `now.__proto__` gave an object of the engine's own. `has()` is false there now, as of anything that is no
  map, nothing can be named `__proto__`, and a key worked out in `[]` is text, a number or a bool.

An export or import of a published document only warns of what is refused now and was taken before, so that
the new draft can repair it.
