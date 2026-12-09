---
'@grantgate/expression': minor
'@grantgate/config-model': minor
---

Add `re2FullMatch`, `re2Groups`, `re2Find` and `re2GroupNames` for matching values against RE2 patterns, reading their groups and where a match is (from any position, so overlapping matches can be found), and listing the named groups a pattern really compiles. Add `RELEASE_EVENT_TYPES` for the events a release records (announced, reannounced, enriched, failed, superseded, restored, withdrawn, fields_updated), `UNSTARTED_RUN_STATUSES`, and `parseCalverFormat`. A `calverFormat` that has a letter outside its tokens, gives a part twice, or puts a token of varying width (`MM`, `DD`, `MINOR`, `MICRO`) next to another number without a separator, is now refused at publish, as is a `regex` version pattern whose text has no `major` or `value` named group (a group RE2 does not really compile, such as one inside a character class, is reported when a tag is announced).
