---

title: Approvals
summary: How many people have to agree before a run is sent, who they may be, and how long the request waits.
related: [environment.protected, environment.policies.businessHours]
---

A run that needs approvals waits until enough people have agreed. One rejection closes it.

The number asked is the largest of what the environment sets, what the action sets, 1 where the environment is [protected](environment.protected), and 1 where a rule or the [office hours](environment.policies.businessHours) ask for an approval.

**Not your own run.** Whoever asked for a run cannot approve it. They can only where **May whoever asked for a run approve it** is turned on here, the action does not forbid it, and the environment is not [protected](environment.protected). Without that, where only one person may approve, that person cannot start a run that needs approval.

**Who can approve.** With no list, whoever holds the Approver or Project admin role, and owners and admins of the organization. A list names roles or email addresses; groups do not count yet. Someone on it still needs a role that may approve: Approver, Project admin, or owner or admin of the organization. An action with a list of its own uses that one.

A run is refused at the start when there are not enough people who could approve it.

**How long a request waits** is 24 hours unless you write another time, from 1 minute to 30 days. An action with a time of its own uses that one instead. A run nobody answered by then expires.

**Example:** 2 approvals, waiting `4h`. Two people other than the one who asked have to agree, within four hours unless the action writes its own time.
