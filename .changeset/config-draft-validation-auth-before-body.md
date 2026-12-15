---
'@grantgate/server': patch
---

Check project configuration access before reading draft-edit and validation request bodies, then refresh it after the upload. Keep the existing body size limits and draft preconditions.
