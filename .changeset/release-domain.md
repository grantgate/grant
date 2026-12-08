---
'@grantgate/expression': minor
'@grantgate/config-model': minor
---

Add `re2FullMatch`, `re2Groups` and `re2LastMatch` for matching values against RE2 patterns in linear time and reading their groups. Add `RELEASE_EVENT_TYPES` for the events a release records (announced, reannounced, enriched, failed, superseded, restored, withdrawn, fields_updated), `UNSTARTED_RUN_STATUSES`, and `parseCalverFormat`. A `calverFormat` that gives a part twice, or puts a token of varying width (`MM`, `DD`, `MINOR`, `MICRO`) next to another number without a separator, is now refused at publish, as is a `regex` version pattern without a `major` or `value` named group.
