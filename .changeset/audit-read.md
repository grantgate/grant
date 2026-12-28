---
'@grantgate/server': minor
---

`GET /api/v1/audit` reads the audit log, newest first and a page at a time (at most 100), filtered by project,
actor, action, and a from/to time range. Someone with `audit.read` in the organization sees all of it, with
each caller's address and user agent; someone whose `audit.read` comes only from a project role names that
project and sees that project alone, without the address. Each item carries the actor and subject with their
names looked up for the page at once, the project (slug and name), and the action's payload. An unknown
action, actor or time is refused with what to write instead.
