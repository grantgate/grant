---
'@grantgate/config-model': patch
'@grantgate/cli': patch
---

`grant project validate` names the fields of the schema in the location of a finding, where many showed as
`[key]`. A key written in the file still shows as `[key]`, also where it is a word the schema has elsewhere.
