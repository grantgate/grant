---
'@grantgate/connector-sdk': minor
'@grantgate/connector-github': minor
'@grantgate/server': minor
---

A GitHub connection lists the inputs a workflow declares:
`GET /api/v1/connections/{id}/lookup/workflow_inputs?repo=owner/name&workflow=deploy.yml`, on `&ref=` or the
default branch, with each input's type, whether it is required, its default and the options of a choice. Where
the file cannot be read for inputs, the answer says why as `unusable`. It needs the App's permission
**Contents: Read-only**. An executor's mapping in the connection kinds names the list in `lookup`.

The GitHub connector now depends on `yaml` (ISC, no dependencies and no install scripts), pinned: a workflow
file is YAML, and Grant reads no more than 64 KB of it, with the core schema and no custom tags.
