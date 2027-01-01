---
'@grantgate/web': minor
'@grantgate/server': patch
'@grantgate/words': patch
---

The Secrets list of the Variables page sets, replaces and deletes the webhook URL a project keeps for its channels. It says which channels post to it, where cards go now, and who can set it. Deleting a chat connection says that the URLs projects keep for it go with it, and `GET /api/v1/connections/kinds` marks such a kind with `keepsAddresses`. The Thai sentences write `webhook` one way and call the URL one name. `GET /api/v1/projects/{project}/secrets` says with `change` of each chat connection whether you may set or delete a webhook URL there.
