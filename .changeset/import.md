---
'@grantgate/config-model': minor
'@grantgate/core': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

A project can be imported from an export or a template. `readExport` reads the envelope, its document and where its `${NAME}` placeholders stand, refusing placeholders outside the fields that allow them, undeclared ones and ones of the wrong type; `bindExport` puts the chosen values in place. `importRisks` lists what an imported configuration would run, who may run it, and what is easy to miss. The server checks an export at `POST /api/v1/projects/import/check` and creates a project with the export as its draft at `POST /api/v1/projects/import`, once the person has read the risks. The dashboard's Import page walks through it. `createProject` can write a project's first draft with it, atomically. Connection placeholders stay in the draft, and publishing reports them until they are bound. Secrets are listed by name: Grant cannot store their values yet.
