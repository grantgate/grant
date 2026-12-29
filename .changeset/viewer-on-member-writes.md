---
'@grantgate/auth': patch
'@grantgate/server': patch
'@grantgate/web': patch
---

A page left open no longer acts as whoever signed in since. The auth library's organization routes (leaving,
removing a member, changing a role and the rest) and signing out now refuse a request whose `x-grant-viewer`
names someone other than the person signed in, with 409 `auth.session_changed` and nothing done, as Grant's own
routes do; `POST /api/v1/me/active-org` does too. The dashboard sends the header with all of them. A request
without it goes on as before.
