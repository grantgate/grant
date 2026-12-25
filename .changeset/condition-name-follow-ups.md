---
'@grantgate/core': patch
'@grantgate/expression': patch
'@grantgate/server': patch
---

A release route that fails is now passed over only where it could not have matched anyway, the values that are
null being what they are: nothing is under a null, and neither `in` nor a comprehension can look in one. It is
judged by the parsed condition and no longer by its words. Every other failure sends nowhere and keeps the
default channel from being used, so guard a value that may be null, as in
`event.release.url != null && event.release.url.startsWith("https")`. Publishing no longer warns of a name
that `has()` or `in` has shown to be there, says why a JSON field with a `default` may hold text, and speaks
of a list position a release event always has empty only where the condition cannot succeed with it or
nothing else in it looks at the list.
