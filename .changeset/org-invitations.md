---
'@grantgate/server': minor
'@grantgate/auth': minor
---

Owners and admins can invite people to the organization by email: `POST /api/v1/org/invitations` answers a link once, to send by hand; it lasts 7 days and is taken once, by the invited address. `GET` lists the open invitations, marking those whose link no longer works, and `DELETE /api/v1/org/invitations/{id}` withdraws one. Inviting an owner or admin takes a passkey confirmation. A new first master key ends open invitation links. **Breaking:** the library's invitation routes under `/api/auth/organization/`, `list-invitations` among them, no longer answer over HTTP.
