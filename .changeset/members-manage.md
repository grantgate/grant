---
'@grantgate/web': patch
---

Owners and admins can change an organization member's role or remove a member from the Members page, and
anyone can leave an organization from the Organizations page. A role change shows the role now and the new one
and warns before lowering one's own role; removing and leaving say that project roles go at once and that a new
invitation does not bring them back. A promotion to owner or admin asks for a passkey confirmation, the last
owner cannot be lowered, removed or leave, and an admin cannot change or remove an owner.
