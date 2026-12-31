---

title: What it runs
summary: What Grant does when a run is sent: start a GitHub workflow, send an HTTP request, or keep a checklist.
related: [action.executor.config.ref, action.mapping, actions]
---

- **GitHub workflow** starts a `workflow_dispatch` workflow through a GitHub connection. Unless the action's result setting says otherwise, Grant asks GitHub how it ends.
- **HTTP request** sends one request through an HTTP connection. Grant cannot ask such a target how it went.
- **Manual checklist** sends nothing. People work through its items on the run's page and say how it ended.

The connection holds the address and the secrets. It belongs to the organization, and an action only names it. For an HTTP connection, a project may keep secret values of its own.

A connection may be limited. One the project may not use cannot be chosen. One that sends only to protected environments does not send a run for any other, and the choice says which of the action’s that leaves out.

**Example:** a GitHub workflow with the repository `acme/web`, the workflow `deploy.yml` and the branch `main`.
