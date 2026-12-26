---
'@grantgate/server': patch
---

`POST /api/v1/projects/{project}/actions/{actionId}/dry-run` shows what an action would do for a release
without doing it: the checks a run start makes, told of the person asking, what publishing the draft and
sending the run would refuse, and the request it would send, with `••••` where a secret goes. Nothing is
written or sent, no secret is opened and no name is looked up.
