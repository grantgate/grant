---

title: Approvals of an action
summary: How many approvals a run of this action needs, and whether whoever asked may give one.
related: [environment.policies.approvals, environment.protected, action.guards]
---

The number a run needs is the largest of what this action sets, what the [environment](environment.policies.approvals) sets, 1 where the environment is [protected](environment.protected), and 1 where a rule or the office hours ask for an approval. Setting 0 here lowers nothing that another asks.

**Not your own run.** Whoever asked for a run cannot approve it. They can only where the environment allows it, this action does not say **Not by whoever asked for it**, and the environment is not protected. With no environment, only where this action allows it. Without that, where only one person may approve, that person cannot start a run that needs approval.

**An approval counts for** 24 hours unless a time is written. A time written here is used instead of the environment's. A run that has waited longer expires.

One rejection closes a run. A run is refused at the start when not enough people could approve it.

**Example:** 2 approvals for a rollback. In Production it then waits for two people, and neither is the one who asked.
