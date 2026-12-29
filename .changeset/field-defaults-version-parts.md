---
'@grantgate/core': patch
---

A field's default reads `release.version.prerelease` and `release.version.build` as every other template does:
the text the tag writes (`rc.1`), and nothing where the tag has none, rather than a list.

A published default that treats them as lists changes, so look for these three:

- `| join('.')` now renders nothing: write `{{ release.version.prerelease }}`, which is already joined with dots.
  A required field left empty by it makes the announcement refused.
- `[0]` now renders nothing. No filter splits text, so a part on its own has to be sent by the announcement.
- `| slice(0, 1)` now cuts the text (`r`), not the list.

A calver default reading `release.version.parts` renders nothing too.
