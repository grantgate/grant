---
'@grantgate/server': patch
---

An older published configuration can be taken back over the API: `POST …/config/revisions/{revisionId}/restore-draft` opens it as the project's draft, to be checked and published like any other. It keeps the project's current slug, never overwrites an open draft, and refuses a stored revision that no longer matches its hash.
