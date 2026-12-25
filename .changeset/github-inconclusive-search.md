---
'@grantgate/connector-github': patch
'@grantgate/connector-sdk': patch
---

A search for the run of an uncertain dispatch now fails, instead of finding nothing, where finding nothing proves nothing: the action sends no `grant_context`, so its runs carry no marker; a run since the dispatch carries no marker at all, as in a workflow without `run-name`; or 500 runs were read and there may be more. A search looks only at runs created from a minute before the dispatch to 10 minutes after it, and an action without `grant_context` is answered without a request. The fake GitHub of `connector-sdk/testing` takes a `created` range.
