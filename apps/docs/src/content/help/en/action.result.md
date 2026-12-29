---

title: Result
summary: How Grant learns how a run ended, how long it waits, and what its card says.
related: [action.executor, action.notify]
---

- **From the provider**: Grant asks. For a GitHub workflow, how the workflow run ended.
- **Reported back by a callback**: the run is not done until the job reports, for a deploy that goes on after its workflow.
- **Said by a person**: a person records the end. A checklist always ends this way.
- **Not followed**: the run counts as succeeded as soon as it is taken.

Where none is chosen, a GitHub workflow is asked of GitHub, an HTTP request waits for its job to report, and a checklist for a person. Which can be chosen depends on [what it runs](action.executor).

A run with no end after **2 hours**, or the time you set from 1 minute to 7 days, counts as timed out.

**Titles** and a **note** are what the card in chat says of the end. They may use values in double braces.

**Example:** a note `Check the dashboard at {{ project.vars.DASHBOARD }}` on a deploy.
