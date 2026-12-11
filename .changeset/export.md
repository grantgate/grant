---
'@grantgate/config-model': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

Export a project. `buildExport` turns a published configuration into the envelope import reads: every connection becomes a `${NAME}` placeholder, and so does each channel target, list of people (one placeholder for each list, for as many people as whoever imports has), variable or repository the person chooses (all channel targets and people in a template), and secrets go by name and description only. A template that still holds an address is refused (CFG-609). Environment approvers may now be placeholders, and publishing reads a `${NAME}` with spaces around it as one, as importing does. `POST /api/v1/projects/{project}/export` exports what is published, for those who may configure the project, and refuses an export import would not take, such as a template without its metadata, or choices the published revision does not have; the revision exported is in `X-Grant-Revision`. The dashboard's Export page offers the choices, a template's metadata and docs, and the file to download or copy. `@grantgate/config-model` also exports `VAR_NAME`.
