---
'@grantgate/server': patch
---

`GET /api/v1/events` tells a signed-in person what changes in their organization, as server-sent events that
carry ids and a status. One process holds `GRANT_SSE_MAX_CONNECTIONS` streams at most (2000 unless set). A
reverse proxy must not buffer that path. What a browser says comes from another site is refused. A process
opens 100 at once, and tells further tabs to come back in a few seconds.
