---
'@grantgate/config-model': minor
'@grantgate/words': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

A finding of the configuration checks can say which sentence it is, in `words`, beside its English: an id and
what the sentence names, so that a page can say it in another language. The findings about a document's
structure are named so far, and the dashboard says them in Thai where it lists findings, beside a field and on
the Cards page; what has no name yet is shown in English and marked as English. `ConfigIssue.words` is optional, and
no code, severity, path, English message or `params` changed.
