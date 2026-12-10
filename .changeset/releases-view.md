---
'@grantgate/db': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

See the releases CI announced. `GET /api/v1/projects/{project}/releases` lists a project's releases newest first, a page at a time, filtered by release type, status and part of the tag, and `GET /api/v1/releases/{releaseId}` shows one release with its project and its latest 50 events; both are read with the session by anyone in the organization. `ReleaseStore` gains `listReleases`, and `listReleaseEvents` can return only the latest events. The dashboard has a Releases page per project, with its filters in the URL, and a page per release with its fields by label and what happened to it; projects link to it, and a project's pages link to each other.
