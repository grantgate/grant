---
'@grantgate/config-model': patch
'@grantgate/server': minor
---

Describe the HTTP API at `GET /api/v1/openapi.json` (OpenAPI 3.1), open to anyone. For each route it says who may call it, what it takes (parameters, headers and request body), the fields of what it answers, and the statuses and `code`s it refuses with. `config-model` exports the export file's schema and its placeholder schema.
