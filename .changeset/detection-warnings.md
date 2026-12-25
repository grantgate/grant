---
'@grantgate/config-model': patch
'@grantgate/core': patch
'@grantgate/server': patch
'@grantgate/cli': patch
---

Validating and publishing a configuration now warns of release settings that nothing acts on yet: a
detection source of kind `scm_tag`, `scm_release` or `ci_run` (CFG-714), `matching.paths` (CFG-715), and the
`source` or `workflow` of an `api` or `manual` source, which keeps it from ever matching (CFG-716). Releases
come only from `api` and `manual` sources that have neither. Like other warnings, publish with
`acknowledgeWarnings: true`; a published revision keeps working.

Such a source is no longer taken for one that accepts releases from the API: the older release route's
settings and its page refuse it, the hint of a refused announcement offers only what can be sent and says
which field to remove, and the tag tester answers with a `warning` for a source that nothing sends.

A saved mapping of the older release route that names such a type has to be corrected before the next save:
the whole mapping is saved at once, so one such entry refuses every change. Remove the field from the source
and publish, or stop naming the type in the mapping.
