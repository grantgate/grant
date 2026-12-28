---
'@grantgate/core': patch
'@grantgate/server': patch
'@grantgate/web': patch
---

Validating and publishing warn (CFG-717) of a result title or note that reads a name the card of an ended run
does not hold: a misspelling, an input, a fact Grant does not record there, or a field or variable the project
does not have or not every release does. The warning points at the text and says what may be written instead;
a `default` filter fills a missing or null name, but not a list or map Grant does not record yet. The actions
list now says which settings are still changed in the JSON of the configuration.
