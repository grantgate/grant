---
'@grantgate/core': patch
'@grantgate/server': patch
---

A release card no longer carries a credential that a build announced. A release notes link with a user name,
a password or a token in it is left off, with a warning in the server log. In tags, branch names and custom
fields, a link with a user name or a password in it is hidden, and so are recognisable tokens. Routes are still
judged by the values as they were announced.
