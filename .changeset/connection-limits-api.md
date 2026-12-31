---
'@grantgate/config-model': patch
'@grantgate/db': patch
'@grantgate/words': patch
'@grantgate/server': patch
'@grantgate/web': patch
---

Organization owners and admins can limit which projects may use a connection, and have it send only to
protected environments, over the API. Loosening asks for a passkey again, and a tighter limit that would stop
something published is saved only after it has said what. The Audit log records each change.

For operators: a server of a version before these limits ignores them, so do not run one beside or roll back
to one after setting a limit.
