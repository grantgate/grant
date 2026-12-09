---
'@grantgate/config-model': minor
'@grantgate/server': minor
---

Projects can be created and configured over HTTP. `POST /api/v1/projects` creates an empty project, and `PUT /api/v1/projects/{project}/config/draft` writes its one shared draft: the first write sends no `If-Match`, and every later write, discard, publish, approval or rejection sends the `ETag` it read (the revision and its version), so nobody acts on an edit they have not seen. `POST …/config/validate` checks the draft or a document the way publish does: its shape, its references, every CEL condition and template in the context it runs in, and its cards. `POST …/config/publish` publishes the draft version the caller saw once its errors are fixed and its warnings acknowledged. A change that touches a protected environment, where its cards go, or the secrets its actions read, waits for approval, and `POST …/config/revisions/{revisionId}/approve` or `/reject` (with a reason) decides it; nobody who opened, saved or submitted the revision may approve it. `GET …/config` serves the published configuration. `@grantgate/config-model` also exports `configIssue`, `label` and `slug`.
