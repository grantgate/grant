---
'@grantgate/core': minor
'@grantgate/server': minor
---

Check each action's executor settings with its connector (CFG-502) when a draft is validated, published or approved: a GitHub workflow or HTTP request that could never be sent is no longer published, and each problem names the setting, at the source when the action took the value from there. A connector's warnings, such as `correlation_needs_context` or an `Authorization` header that refers to no secret, now need acknowledging at publish. Importing does not refuse what a connector finds, so that a project can be moved and repaired in the new draft: checking a file to import lists it in `warnings`, and the answer to an import says of the new draft what publishing will, `errors` for what publishing refuses (a connection still to be chosen included) and `warnings` for what it asks to acknowledge. An export is not stopped by it. A configuration already published is read without these checks: it still loads and exports, and takes runs as before.
