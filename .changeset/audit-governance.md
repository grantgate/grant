---
'@grantgate/server': minor
---

Record what people change in Grant in an append-only audit log: first-run setup, projects (created, renamed,
archived, restored), configuration revisions (submitted, approved, published, sent back, withdrawn,
discarded, restored as a draft), project roles (the roles before and after), organization invitations,
connections (kind and the names of secrets written or removed, never their values), API tokens (scopes and
project) and the older release route's settings and secret. Each record keeps who acted, the caller's
address, their user agent cut to 256 characters, and what tells the story of the action, never a secret, a
token, an invitation address, an email or a person's name. The server's log line stays. A change is answered
as stored even when the audit write fails: the failure is logged with the whole event.
