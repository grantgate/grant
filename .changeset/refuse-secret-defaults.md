---
'@grantgate/config-model': patch
'@grantgate/server': minor
---

A secret input no longer takes a default, an expression included: it is kept in the configuration, where
every member can read it. Publishing refuses one and says to remove it or to use a named secret, and an
export leaves it out. Import only warns, so that the new draft can put it right. A project published with such a value should remove it,
and treat the value as exposed and change it: earlier revisions still hold it.
