---
'@grantgate/core': patch
'@grantgate/connector-github': patch
---

The GitHub workflow snippet reports a result with `curl` instead of `@grantgate/cli`. Hints about a run that
cannot be found, and about undeclared inputs, say what the workflow needs instead of pointing at a snippet
that no screen shows.
