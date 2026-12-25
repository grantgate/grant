---
'@grantgate/connector-sdk': patch
'@grantgate/connector-github': patch
'@grantgate/core': patch
'@grantgate/server': patch
---

`GET /api/v1/projects/{project}/actions/{actionId}/snippet` answers the workflow to add to a repository for an
action, from the draft or the published configuration. A connector module may now name the snippets it writes
(`snippets`), and `core` exports `executorIssues`.
Its steps read each input as `GRANT_INPUT_<NAME>`, so that no input name replaces a variable of the shell or
the runner.
