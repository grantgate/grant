---

title: Who may run and approve
summary: What a press of the button has to get through: who may press it, who approves, and how it is confirmed.
related: [action.guards.approvals, action.guards.confirm, environment.policies.approvals]
---

**Who can run it.** Without a list: deployers and project admins, and owners and admins of the organization. A list of roles or email addresses narrows who of them can press this one, and gives nobody a role they do not have. A list of addresses alone leaves out everyone else, admins too. Approvers, builders and viewers cannot, unless they also have a role that can. Groups do not count yet.

**Who can approve it.** What each environment says, or a list of the action's own, which then replaces theirs. With no list at all: approvers, project admins, and owners and admins.

Before a run is sent it may also wait for [approvals](action.guards.approvals), ask to be [confirmed](action.guards.confirm), ask for a [passkey](environment.policies.stepUp) or ask for a reason of at least 10 characters.

The environment and the rules can ask for more than the action does, never less.

**Example:** "Deploy to production" run by deployers, approved by project admins, with a reason required.
