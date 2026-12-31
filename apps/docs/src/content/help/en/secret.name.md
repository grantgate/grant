---

title: Secrets
summary: The project names its secrets. Each value is kept for this project or on a connection, and never shown again.
related: [variables, channel.target]
---

A secret is read in two places:

- the **headers** and **authentication** of an HTTP request an action sends, written `{{ secrets.NAME }}`;
- the address of a [webhook channel](channel.target), which is the name alone.

Conditions, cards and what an action maps cannot read a secret. A GitHub workflow uses the secrets kept in GitHub.

For an HTTP request, this project can keep its own value for the connection the request goes through: **Set a value** in this list. Without one, a run uses the secret the connection keeps, which an owner or admin of the organization sets. A webhook channel reads from its connection only.

Project admins and builders set a project’s values, as do owners and admins of the organization. A name that can reach a protected environment takes a project admin and a passkey confirmation. Grant reads a value when it sends, and never shows it again.

**Example:** a header `Authorization` with the value `Bearer {{ secrets.DEPLOY_TOKEN }}`, and `DEPLOY_TOKEN` set in this list for the action's HTTP connection.
