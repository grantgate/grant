---
'@grantgate/web': minor
---

The Audit page lists who changed what in the organization and in a project, newest first, in English and
Thai. Each row is a sentence with its time and project, links to the run, release, revision history or
project it names, and opens its details: the exact time with its zone, the actor, the caller's address and
browser where the server gives them, the reason and the payload. Filters for project, action, actor and a
range of days live in the address; the page is loaded as its own chunk and follows the server's refusals in
its words.
