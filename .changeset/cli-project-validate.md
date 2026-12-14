---
'@grantgate/cli': minor
'@grantgate/config-model': patch
---

Add `grant project validate <file.json>` to check project documents and exports offline. The command checks structure and internal references without contacting a server or using credentials.

Use array indices in configuration diagnostics when an identity is invalid or too long.
