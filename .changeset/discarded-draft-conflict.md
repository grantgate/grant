---
"@grantgate/server": patch
"@grantgate/web": patch
---

A write on a draft that was discarded meanwhile now answers `412 config.draft_discarded`, and one on a draft
that was published `412 config.draft_published`, instead of saying it was one or the other, that the draft
changed, or that there is none. Where another draft has been opened since, the answer carries its ETag. The
configuration page says which happened.
