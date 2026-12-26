---
'@grantgate/server': minor
---

Validating and publishing now refuse a regex or a glob that cannot be read (CFG-306), at the field that holds it,
where it was taken before, to fail at an announce or a run if it was used: a tag pattern, a branch or path glob, a
regex version pattern, the pattern of issue keys and the pattern of an input. A project published with one has to
correct it in its next publish. Checking an import only warns, and the draft it makes is to be corrected.
