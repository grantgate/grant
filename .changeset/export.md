---
'@grantgate/config-model': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

Export a project. `buildExport` turns a published configuration into the envelope import reads: every connection becomes a `${NAME}` placeholder, and so does each channel target, email, variable or repository the person chooses (all channel targets and emails in a template), and secrets go by name and description only. `POST /api/v1/projects/{project}/export` exports what is published, for those who may configure the project, and refuses an export import would not take, such as a template without its metadata. The dashboard's Export page offers the choices, a template's metadata and docs, and the file to download or copy. `@grantgate/config-model` also exports `VAR_NAME`.
