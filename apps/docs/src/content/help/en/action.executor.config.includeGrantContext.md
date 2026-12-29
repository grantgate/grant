---

title: Grant context
summary: What Grant adds to what it sends, so that a job can report back about its run.
related: [action.executor, action.mapping]
---

With it on, a GitHub workflow gets an input `grant_context`, and an HTTP target a header `X-Grant-Context`: the run's ID and address, where to report, and a token for this run.

A GitHub workflow **has to declare** the input `grant_context`, or GitHub refuses to start it. It also has to put `grant:<run id>` in its `run-name`, which is how Grant finds a run whose answer was lost.

It is on unless you turn it off. Turn it off only for a job that cannot take it. A report from the job is then not possible.

Anyone who can read the repository's Actions may see the token. It works for that one run.

**Example:** in the workflow file:

```
run-name: "deploy · grant:${{ fromJSON(inputs.grant_context).runId }}"
on:
  workflow_dispatch:
    inputs:
      grant_context: { type: string, required: true }
```
