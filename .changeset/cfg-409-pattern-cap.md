---
'@grantgate/expression': minor
'@grantgate/server': minor
---

Validating and publishing now refuse a configuration whose patterns, those in conditions too, are too many or too
large together (CFG-409), so that compiling them cannot hold the server for long. It is told from their text
alone: there is room for some 900 globs or short regexes, and fewer regexes that are long or fold case. A transfer and an import check only warn, a dry run of such a draft is
answered with 422, and what is published already runs as before. A regex that is refused is no longer compiled
again for each condition that holds it.
