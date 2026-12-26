---
'@grantgate/expression': patch
'@grantgate/core': patch
'@grantgate/server': patch
---

A short condition could hold the server for minutes, or double a list or a text until the memory was full.

Each evaluation has a budget of work now, counted as it runs, and what it builds has a longest length: 10,000
items for a list, 65,536 characters for a text. Past a limit the condition cannot be evaluated, which `||` and
`exists()` do not get past: a rule still restricts, an action is hidden and a route sends nowhere. A published
condition that does that much work fails from now on.

A version with a number larger than 9223372036854775807, such as `1.0.20261226120000123456`, could be
compared before. `semver()`, `semverCompare()` and `semverSatisfies()` refuse it now.

A version range is read whole now: one like `<1.0.0 || oops` is refused, where it was taken for a version
that the first part covers. A glob that cannot be compiled, or is too long, is reported when the condition is
published.
