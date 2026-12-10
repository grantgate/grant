---
'@grantgate/db': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

See the releases CI announced. `GET /api/v1/projects/{project}/releases` lists a project's releases newest first, a page at a time, filtered by release type, status and part of the tag, and `GET /api/v1/releases/{releaseId}` shows one release with its project and its latest 50 events, saying when older ones are left out; both are read with the session by anyone in the organization. `ReleaseStore` gains `listReleases`, and `listReleaseEvents` can return only the latest events. The dashboard has a Releases page per project, with its filters in the URL, and a page per release with its fields by label and what happened to it; projects link to it, and a project's pages link to each other. Search params are read and written as plain text, so a link typed by hand keeps what it says. A project slug, id or page cursor with U+0000 is no longer a server error on Postgres, a token list cursor must name a token by its UUID as on every dialect, and `release.created_at` is stored to the millisecond on Postgres, as page positions hold it.
