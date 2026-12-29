---

title: Roles in this project
summary: Every member of the organization can read a project. A role adds what they may do in it.
related: [access.members, access.passkeys]
---

- **Viewer** changes nothing. Members read the project without it.
- **Deployer** creates releases, runs actions and cancels their own runs.
- **Approver** approves runs and reads the audit log.
- **Builder** configures and publishes, creates releases and reads the audit log.
- **Project admin** can do what all of these can, cancel anyone's run and give roles.

Someone with several roles can do what any of them allows. An action or an environment can still narrow who runs or approves it.

[Owners and admins](access.members) of the organization have a Project admin’s rights here without being listed. An action or environment that names only people can still leave them out. A member who creates a project becomes its Project admin.

Roles are given to people who are in the organization already. Without an end date they stay until taken away; an end is at most 30 days away.

Making someone a Project admin, or for longer than they are one, asks for your [passkey](access.passkeys). Changes apply at once and are written to the audit log. They are not part of the draft.

**Example:** Deployer for the team that ships, and Approver for a lead, ending in two weeks while they cover for someone.
