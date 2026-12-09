---
'@grantgate/server': minor
'@grantgate/sdk': minor
'@grantgate/cli': minor
---

CI can announce releases: `POST /api/v1/projects/{project}/releases` with a project CI token that has `release.create`, or `grant release announce --tag <tag>` with `GRANT_URL`, `GRANT_TOKEN` and `GRANT_PROJECT` set. On GitHub Actions the command links the run page, and on the push of a tag takes the tag, its commit and its ref from the run; elsewhere pass `--commit`. `--attempt` is sent only when given. Options of other commands are refused rather than ignored. The project's published release types decide what the tag becomes, and the answer says what Grant did (`created`, `unchanged`, `updated`, `status_changed` or `reannounced`) with any warnings. Sending the same announcement again changes nothing, so a retried CI step is safe. Errors say why a tag was refused and how to fix it, a project with no published configuration gets `project.not_published`, and each token may announce 120 times a minute. A published configuration at another schemaVersion is migrated before use, or refused with `config.unreadable`. The SDK adds `announceRelease` and `grantBaseUrl`, which takes only https (http for localhost) so a token is never sent in clear; a token with spaces or line breaks is refused before it is sent, and a Grant that cannot be reached is named with the reason.
