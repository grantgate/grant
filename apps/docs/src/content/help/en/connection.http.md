---

title: HTTP connection
summary: One service your actions send requests to: its base URL, and the secrets they send it.
related: [action.executor, connection.secrets]
---

**Base URL** is where every action of this connection sends its request, or to a path it adds. https only, on port 443 or 8443. A service on a private network also has to be allowed with `GRANT_EGRESS_ALLOW_PRIVATE` on the Grant server.

The connection sends no credentials by itself. Add secrets under names you choose, and write the header or authentication that uses them in each action.

Changing the base URL needs every secret typed again, because they are sent there, and removes the values projects keep for this connection.

**Test the connection** only asks whether something answers at the base URL. It checks no credentials.

Grant cannot ask such a service how a run went. The action's result setting says how a run ends.

**Example:** the base URL `https://deploy.example.com/api`, a secret `DEPLOY_TOKEN`, and an action whose `Authorization` header is `Bearer {{ secrets.DEPLOY_TOKEN }}`.
