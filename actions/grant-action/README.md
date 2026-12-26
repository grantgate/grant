# grant-action

Not built yet (P-03). Until it is, a workflow announces releases and reports runs through Grant's API. Grant
writes a workflow for an action (`GET /api/v1/projects/{project}/actions/{actionId}/snippet`). Where the
action's result mode is `callback` and it sends `grant_context`, that workflow has a step that reports the
result with `curl`.
