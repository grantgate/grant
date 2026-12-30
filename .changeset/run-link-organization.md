---
'@grantgate/server': patch
---

The link to a run that Grant gives to CI (`runUrl` in `grant_context`, and `{{ run.url }}` in what an action
sends and in a checklist's instructions) names the run's organization, as the links of cards do. It now has a
query, `?org=<id>`: a template that appends a `?…` or a path to it has to take that into account.
