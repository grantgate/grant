---
'@grantgate/core': minor
'@grantgate/words': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

The findings about who can run and approve, what this version cannot run, secrets kept nowhere, choices and
defaults, and a project's own value that a publish would newly send to production (CFG-719) are named too, so
the dashboard says them in Thai. CFG-719 names who set a value as far as its English does, and no further. No
code, severity, path, English message or `params` changed.

For a library user of `@grantgate/core`: `OwnSecret.setBy` is now the sentence with its words, as `said()` of
`@grantgate/words` answers it, and `checkConfig` takes it so.
