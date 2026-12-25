---
'@grantgate/server': minor
---

`GET /api/v1/links/{token}` opens a signed link from chat. It tells a signed-in member of the link's
organization what the confirm page shows: the release, the action, the environment, who would be recorded as
asking, and whether the card is out of date. It only reads. Links are signed with their own subkey of
`GRANT_MASTER_KEY`, hold ids only and end after 24 hours. After a key rotation they keep working while the old
key is still listed.
