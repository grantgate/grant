---
'@grantgate/cli': minor
'@grantgate/core': patch
'@grantgate/sdk': minor
'@grantgate/server': minor
---

The announce API takes `changes` and `buildUrl`, `grant release announce` takes them as `--change <message>`
and `--build-url <url>`, and the older release route keeps the `changes` and `run_url` it was already sent,
which no field reads there.
A release answers its `buildUrl` and `changesCount`, and reading one release answers its `changes`.

What changes for callers:

- The announce API refuses `changes` that is not a list of
  `{ message, sha, author, pr, prUrl, issues, committedAt }`, and a `buildUrl` that is not an `https` URL free
  of user name and password.
- For a release already built, a different list of changes for the same commit is a new build, on a release
  type that takes re-announcements: runs that have not started expire. This reaches pipelines of the older
  release route, whose lists were not kept before. The first list a release is told is added in place. Leave
  `changes` out on a re-run of CI.
- `grant release announce --set changes…` and `--set buildUrl…` are refused: use `--change` and `--build-url`.
