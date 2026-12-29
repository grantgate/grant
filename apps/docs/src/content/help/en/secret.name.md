---

title: Secrets
summary: The project names its secrets. Their values are kept on connections, and never shown again.
related: [variables, channel.target]
---

A secret is read in two places:

- the **headers** and **authentication** of an HTTP request an action sends, written `{{ secrets.NAME }}`;
- the address of a [webhook channel](channel.target), which is the name alone.

Conditions, cards and what an action maps cannot read a secret. A GitHub workflow uses the secrets kept in GitHub.

An owner or admin of the organization adds the value to the connection that the action or channel uses. Grant reads it when it sends, and never shows it again.

This list shows every name the configuration reads, and whether the connection asked keeps one.

**Example:** a header `Authorization` with the value `Bearer {{ secrets.DEPLOY_TOKEN }}`, and `DEPLOY_TOKEN` added to the action's HTTP connection.
