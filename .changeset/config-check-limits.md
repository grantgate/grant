---
'@grantgate/core': patch
'@grantgate/expression': patch
'@grantgate/server': patch
'@grantgate/web': patch
---

A person may make 15 calls a minute that check a configuration, counted together: validating, checking an export,
importing, publishing and approving. Past that the answer is 429 with `Retry-After`, and the page of a draft that
waits for approval shows it without asking again. Testing tags against a draft whose tag, branch and version
patterns are over the limit (CFG-409) is answered with 422 and that error. A pattern longer than 512 characters
says so, and no longer counts towards that limit.
