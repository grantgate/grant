---
'@grantgate/web': patch
'@grantgate/server': patch
'@grantgate/db': patch
---

The confirm page of a chat link says in its own words why a run was refused and what to do next: which run
holds the lock, which run of this build stands in the way of another, or that the person may not run it. Two
refusals of the API say more for it: `run.rerun_not_allowed` names that run as `blockedBy`, and
`run.not_in_run_list` carries `teamsOnly: true` where the action's run guard names only teams.
