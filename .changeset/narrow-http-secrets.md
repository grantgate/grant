---
'@grantgate/core': minor
'@grantgate/expression': patch
'@grantgate/server': minor
---

Publishing now judges an action's settings as a run renders them. Only an HTTP request's `headers`, `auth.secret` and `auth.username` may read secrets, and an HTTP `path` must begin with a literal `/` and hold no `#` or `\` (TPL-131). Both were accepted before, as was a template in a source’s `defaultBranch`, which a run sends as it is written: that is refused now too (CFG-502). An import does not refuse either, and an export is not stopped by it, as with an older freeze schedule, so a project can be moved and repaired in the new draft.
