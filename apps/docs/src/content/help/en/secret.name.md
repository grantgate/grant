---

title: Secrets
summary: The project names its secrets. Each value, and each webhook URL, is kept for this project or on a connection, and never shown again.
related: [variables, channel.target]
---

A secret is read in two places:

- the **headers** and **authentication** of an HTTP request an action sends, written `{{ secrets.NAME }}`;
- the URL of a [webhook channel](channel.target), whose target is the name alone.

Conditions, cards and what an action maps cannot read a secret. A GitHub workflow uses the secrets kept in GitHub.

For an HTTP request, this project can keep its own value for the connection the request goes through: **Set a value** in this list. Without one, a run uses the secret the connection keeps, which an owner or admin of the organization sets. Project admins and builders set a project’s values, as do owners and admins of the organization. A name that can reach a protected environment takes a project admin and a passkey confirmation.

For a webhook channel, this project can keep its own webhook URL for the channel’s connection: **Set the webhook URL**. Cards then go to it, and without one to the URL the connection keeps. Only a project admin, or an owner or admin of the organization, can set or delete it, as the URL alone decides which space gets the project’s cards. While any environment is protected, that takes a passkey confirmation. Whoever has the URL can post to the space, and deleting it here does not revoke it: remove the webhook in the chat for that.

Grant reads a value when it sends, and never shows it again.

**Example:** a header `Authorization` with the value `Bearer {{ secrets.DEPLOY_TOKEN }}`, and `DEPLOY_TOKEN` set in this list for the action's HTTP connection.
