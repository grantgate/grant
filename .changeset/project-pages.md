---
'@grantgate/web': minor
---

The dashboard has a Projects page that lists the organization's projects and creates new ones. Each project has a configuration page that shows what is published and edits the shared draft as a JSON document. A project with nothing published starts from a document that takes releases announced from CI. The page saves the draft over the version it read, checks it and lists each error and warning with its path, and publishes it once its warnings are acknowledged. A change that touches a protected environment goes for approval: someone else who can publish approves it or sends it back with a reason, which its author then sees, and the author may withdraw it. When someone else saved first, the page offers to load the latest draft. Members who cannot configure the project see only the published document.
