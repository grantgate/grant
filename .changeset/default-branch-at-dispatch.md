---
'@grantgate/connector-github': minor
'@grantgate/connector-sdk': minor
---

A `github.workflow_dispatch` action that names no `ref` now runs on the repository's default branch, which is read from GitHub before the dispatch (`metadata: read`, which every GitHub App with a repository permission has). The settings check no longer asks for a `ref` that is left out. The fake GitHub answers `GET /repos/{owner}/{repo}`.
