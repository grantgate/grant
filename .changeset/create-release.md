---
'@grantgate/core': patch
'@grantgate/server': patch
---

A signed-in person with `release.create` can create a release with
`POST /api/v1/projects/{project}/releases`, for a release type that takes releases made by hand. It only
creates: a value that is not the stored one is refused with `release.exists`, and a release still building
takes what it lacks until CI announces it.
