---

title: Connections
summary: What Grant signs in to other services with. It belongs to the organization, and projects only choose it.
related: [connection.github, connection.googleChat, connection.http]
---

A connection holds the address and the secrets of one service. An action names a connection to run through, and a channel names one to post through.

- [GitHub](connection.github) starts workflows.
- [Google Chat](connection.googleChat) posts cards.
- [HTTP](connection.http) sends requests to a service of your own.

Only an owner or admin of the organization adds, changes, tests or deletes one. Other members see the list and the names of the secrets, never a value.

Grant tests each connection again every 15 minutes, and soon after it is added or its settings or secrets change. A failed check is a warning only: Grant still tries to use the connection.

One that the published configuration of a project uses cannot be deleted. A draft that uses it does not keep it.

An owner or admin can limit one on its page: to chosen projects, to sending only to protected environments, or both. A project created later is not in the list until it is added. Where staging and production need different limits, use two connections.

**Example:** `GitHub (acme)` for the workflows of the organization's repositories, chosen by the actions of several projects.
