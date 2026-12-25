---
'@grantgate/config-model': minor
'@grantgate/server': minor
---

Serve the JSON Schema of the project configuration document at `GET /api/v1/schema/project-config.json`, for editors and other tools, and export it from `@grantgate/config-model` as `projectConfigJsonSchema()`. It describes shape only: a document that passes it may still be refused at publish.
