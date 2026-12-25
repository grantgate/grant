---
'@grantgate/server': patch
---

`POST /api/v1/projects/{slug}/export` now answers with the file as import parses it: every field the format gives a default is there, such as `metadata.tags` and `requires.connectors`, and text is trimmed.
