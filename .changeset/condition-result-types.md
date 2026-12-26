---
'@grantgate/expression': patch
'@grantgate/core': patch
'@grantgate/server': minor
---

Validating and publishing now refuse a condition that can never answer for taking for true or false a name that
holds something else (CFG-302), such as `release.tag` on its own: it was taken before, and then failed when it
was evaluated. Where another side of the condition can decide, as in `environment.protected || release.tag`,
and of a custom field of a release, it is a warning. A project published with one of the refused has to correct
it in its next publish; until then it runs as it did. Checking an import only warns.
